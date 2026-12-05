import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { FileIcon, extOf, iconSpecOf } from './FileIcon'

function render(name: string, isDir = false): string {
  return renderToStaticMarkup(<FileIcon name={name} isDir={isDir} />)
}

describe('FileIcon', () => {
  it('目录统一黄色文件夹，展开时换开口色', () => {
    const closed = render('src', true)
    expect(closed).toContain('fill="#f0c040"')
    expect(renderToStaticMarkup(<FileIcon name="src" isDir open />)).toContain('#e8b339')
  })

  it('不同类型族用不同轮廓，而不是只换颜色', () => {
    // 代码：尖括号 + 斜杠
    expect(render('main.ts')).toContain('M9.2 4.2 6.8 11.8')
    // JSON：花括号
    expect(render('data.json')).toContain('c-1.2 0-1.7.7-1.7 1.9')
    // 图片：相框 + 山形
    expect(render('cover.png')).toContain('cx="10.5" cy="6.4"')
    expect(render('cover.png')).toContain('M4.1 10.9 6.7 7.7')
    // 压缩包：纸箱 + 封条
    expect(render('dist.zip')).toContain('M2.7 7.5h10.6M8 4.3v3.2')
    // 数据库：圆柱
    expect(render('app.db')).toContain('<ellipse')
    // 终端脚本：窗口 + 提示符
    expect(render('deploy.sh')).toContain('M5.4 6.6 6.9 8.2 5.4 9.8')
    // 文档：页形 + 文本线
    expect(render('notes.txt')).toContain('M4.15 1.9a1 1 0 0 1 1-1')
  })

  it('常见类型都落到具体族，不再共用同一个通用文件', () => {
    const names = [
      'main.ts',
      'App.vue',
      'styles.scss',
      'config.yaml',
      'index.html',
      'main.go',
      'lib.rs',
      'App.swift',
      'Main.java',
      'app.py',
      'photo.jpg',
      'logo.svg',
      'clip.mp4',
      'song.mp3',
      'dist.zip',
      'db.sqlite',
      'brand.woff2',
      'schema.graphql',
      'tool.wasm',
      'notes.md',
      'report.pdf',
      'sheet.xlsx',
      'slides.pptx',
      'Dockerfile',
      'nginx.conf',
      '.gitignore',
      'yarn.lock',
      '.env.local',
      'Makefile',
    ]
    for (const name of names) {
      expect(iconSpecOf(name).kind, name).not.toBe('plain')
    }
  })

  it('特殊文件名优先于扩展名', () => {
    expect(iconSpecOf('package.json')).toEqual({ kind: 'data', color: '#cb3837' })
    expect(iconSpecOf('tsconfig.json')).toEqual({ kind: 'data', color: '#3178c6' })
    expect(iconSpecOf('Cargo.lock').kind).toBe('lock')
    expect(iconSpecOf('.env.production').kind).toBe('config')
    expect(iconSpecOf('README.MD').kind).toBe('markdown')
    expect(iconSpecOf('unknown.zzz')).toEqual({ kind: 'plain', color: '#6b7280' })
  })

  it('extOf 取小写扩展名，点开头与无扩展名返回空串', () => {
    expect(extOf('a.b.TS')).toBe('ts')
    expect(extOf('.gitignore')).toBe('')
    expect(extOf('Makefile')).toBe('')
  })
})
