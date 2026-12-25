import { describe, expect, it } from 'vitest'
import {
  detectServiceKind,
  serviceEntry,
  parseEtimeSeconds,
  parseListenAddress,
  parseLsofListen,
  parseNetstatListen,
  parsePsTable,
  planStop,
  scanListeningCells,
  ServiceScanner,
  ServiceStopError,
  sessionEntryMatches,
  type ExecFile,
  type ListenCell,
  type ProcessInfo,
  type SessionRegistrySource,
  type StopPlan,
  type TerminalOwnerSource,
} from './service-registry'

/** 构造一个假执行器：按命令名返回预置输出，其余命令失败。 */
function fakeExec(outputs: Record<string, { status: number | null; stdout: string }>): ExecFile {
  return (command) => {
    const hit = outputs[command]
    if (!hit) return { status: 127, stdout: '', stderr: 'not found', error: new Error('ENOENT') }
    return { ...hit, stderr: '' }
  }
}

const LSOF_SAMPLE = [
  'p101',
  'cnode',
  'f3',
  'n127.0.0.1:3000',
  'f4',
  'n[::1]:3000',
  'p202',
  'cpython3',
  'f5',
  'n*:5432',
  'p303',
  'cpostgres',
  'f6',
  'n127.0.0.1:8080',
].join('\n')

/** 固定时间基准（毫秒）。 */
const START = 1_700_000_000_000

function proc(
  pid: number,
  ppid: number,
  pgid: number,
  startedAt: number | null,
  commandLine: string,
): ProcessInfo {
  const first = commandLine.trim().split(/\s+/)[0] ?? ''
  const name = first.split('/').filter(Boolean).pop() ?? first
  return { pid, ppid, pgid, startedAt, commandLine, name }
}

function lsofOf(...cells: Array<[pid: number, command: string, address: string, port: number]>): string {
  return cells
    .map(([pid, command, address, port]) => `p${pid}\nc${command}\nf3\nn${address}:${port}`)
    .join('\n')
}

interface ScannerOptions {
  processes?: ProcessInfo[] | null
  lsof?: string
  sessions?: SessionRegistrySource[]
  terminals?: TerminalOwnerSource[]
  titles?: Record<string, string>
  signal?: (plan: StopPlan, signal: NodeJS.Signals) => void
  alivePids?: (pids: readonly number[]) => number[]
  sleep?: (ms: number) => Promise<void>
  stopGraceMs?: number
  now?: () => number
  cacheMs?: number
  execCalls?: { count: number }
}

function makeScanner(options: ScannerOptions = {}) {
  let tableCalls = 0
  const scanner = new ServiceScanner({
    sessionOwners: () => options.sessions ?? [],
    sessionTitle: (sessionId) => options.titles?.[sessionId] ?? null,
    terminalOwners: () => options.terminals ?? [],
    platform: 'darwin',
    exec: () => {
      if (options.execCalls) options.execCalls.count += 1
      return { status: 0, stdout: options.lsof ?? '', stderr: '' }
    },
    processTable: () => {
      tableCalls += 1
      return options.processes === undefined ? [] : options.processes
    },
    now: options.now ?? (() => START),
    cacheMs: options.cacheMs ?? 0,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.alivePids ? { alivePids: options.alivePids } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.stopGraceMs !== undefined ? { stopGraceMs: options.stopGraceMs } : {}),
  })
  return { scanner, tableCalls: () => tableCalls }
}

describe('parseListenAddress', () => {
  it('splits IPv4, wildcard and bracketed IPv6 addresses', () => {
    expect(parseListenAddress('127.0.0.1:3000')).toEqual({ address: '127.0.0.1', port: 3000 })
    expect(parseListenAddress('*:3000')).toEqual({ address: '*', port: 3000 })
    expect(parseListenAddress('[::1]:5173')).toEqual({ address: '[::1]', port: 5173 })
    expect(parseListenAddress('[::]:80')).toEqual({ address: '[::]', port: 80 })
  })

  it('rejects malformed addresses', () => {
    expect(parseListenAddress('missing-port')).toBeNull()
    expect(parseListenAddress('127.0.0.1:')).toBeNull()
    expect(parseListenAddress('127.0.0.1:0')).toBeNull()
    expect(parseListenAddress(':3000')).toBeNull()
  })
})

describe('parseLsofListen', () => {
  it('maps each pid to its command and merges multiple address cells', () => {
    const cells = parseLsofListen(LSOF_SAMPLE)
    const node = cells.filter((cell) => cell.pid === 101)
    expect(node).toHaveLength(2)
    expect(node.every((cell) => cell.command === 'node')).toBe(true)
    expect(node.map((cell) => cell.port)).toEqual([3000, 3000])
    expect(cells.find((cell) => cell.pid === 202)).toMatchObject({
      command: 'python3',
      address: '*',
      port: 5432,
    })
  })

  it('ignores lines without a preceding pid and keeps going after corrupt ones', () => {
    const cells = parseLsofListen('cnode\nf3\nn127.0.0.1:3000\npi\np303\ncnode\nnx\nn127.0.0.1:8080')
    expect(cells).toEqual([{ pid: 303, command: 'node', address: '127.0.0.1', port: 8080 }])
  })
})

describe('parseNetstatListen', () => {
  it('keeps only TCP LISTENING rows and parses their local address', () => {
    const output = [
      'Active Connections',
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       4321',
      '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       99',
      '  TCP    127.0.0.1:5000         127.0.0.1:6000         ESTABLISHED     4321',
      '  UDP    127.0.0.1:5353         *:*                                    4321',
      '  TCP    [::]:5432              [::]:0                 LISTENING       77',
    ].join('\n')
    const cells = parseNetstatListen(output)
    expect(cells).toEqual([
      { pid: 4321, command: '', address: '127.0.0.1', port: 3000 },
      { pid: 99, command: '', address: '0.0.0.0', port: 8080 },
      { pid: 77, command: '', address: '[::]', port: 5432 },
    ])
  })
})

describe('scanListeningCells', () => {
  it('uses lsof on POSIX and tolerates exit code 1 (no matches)', () => {
    const empty: ExecFile = () => ({ status: 1, stdout: '', stderr: '' })
    expect(scanListeningCells('darwin', empty)).toEqual({ cells: [], partial: false })
    const ok = scanListeningCells('linux', fakeExec({ lsof: { status: 0, stdout: LSOF_SAMPLE } }))
    expect(ok.partial).toBe(false)
    expect(ok.cells).toHaveLength(4)
  })

  it('marks the scan partial when the system tool is missing or fails', () => {
    const missing = scanListeningCells('darwin', () => ({
      status: null,
      stdout: '',
      stderr: '',
      error: new Error('ENOENT'),
    }))
    expect(missing).toEqual({ cells: [], partial: true })
    const failed = scanListeningCells('darwin', () => ({ status: 2, stdout: '', stderr: 'boom' }))
    expect(failed.partial).toBe(true)
  })

  it('uses netstat on Windows', () => {
    const exec = fakeExec({
      netstat: {
        status: 0,
        stdout: '  TCP    127.0.0.1:3000   0.0.0.0:0   LISTENING   4321',
      },
    })
    const result = scanListeningCells('win32', exec)
    expect(result.partial).toBe(false)
    expect(result.cells).toEqual([{ pid: 4321, command: '', address: '127.0.0.1', port: 3000 }])
  })
})

describe('parseEtimeSeconds / parsePsTable', () => {
  it('parses elapsed time formats', () => {
    expect(parseEtimeSeconds('05:31')).toBe(331)
    expect(parseEtimeSeconds('1:02:03')).toBe(3723)
    expect(parseEtimeSeconds('16-11:18:50')).toBe(16 * 86_400 + 11 * 3_600 + 18 * 60 + 50)
    expect(parseEtimeSeconds('nope')).toBeNull()
  })

  it('maps ps rows to process info with startedAt derived from etime', () => {
    const output = [
      '  101     1   101 02:03 node /app/server.js --port 3000',
      '  102   101   102    16-11:18:50 /bin/bash -c sleep 30',
      '  103     1   103       03:00 ',
      'garbage line',
    ].join('\n')
    const table = parsePsTable(output, START)
    expect(table).toHaveLength(2)
    expect(table[0]).toMatchObject({
      pid: 101,
      ppid: 1,
      pgid: 101,
      startedAt: START - 123_000,
      name: 'node',
      commandLine: 'node /app/server.js --port 3000',
    })
    expect(table[1]).toMatchObject({
      pid: 102,
      ppid: 101,
      pgid: 102,
      name: 'bash',
      startedAt: START - (16 * 86_400 + 11 * 3_600 + 18 * 60 + 50) * 1000,
    })
  })
})

describe('detectServiceKind', () => {
  it('recognizes compiler and build daemons beyond the display limit', () => {
    const kotlin = 'java -cp /kotlin-compiler-embeddable-2.3.20.jar:' + 'x'.repeat(3000) + ' org.jetbrains.kotlin.daemon.KotlinCompileDaemon'
    const gradle = 'java org.gradle.launcher.daemon.bootstrap.GradleDaemon 9.5.0'
    expect(detectServiceKind(kotlin)).toBe('Kotlin Daemon')
    expect(serviceEntry(detectServiceKind(kotlin), kotlin)).toBe('2.3.20')
    expect(detectServiceKind(gradle)).toBe('Gradle Daemon')
    expect(serviceEntry(detectServiceKind(gradle), gradle)).toBe('9.5.0')
  })

  it('recognizes frameworks before falling back to the runtime', () => {
    expect(detectServiceKind('node /proj/node_modules/.bin/vite --port 5173')).toBe('Vite')
    expect(detectServiceKind('node /proj/node_modules/vite/bin/vite.js')).toBe('Vite')
    expect(detectServiceKind('node /proj/node_modules/next/dist/bin/next dev')).toBe('Next.js')
    expect(detectServiceKind('node /proj/node_modules/nuxt/bin/nuxt.mjs dev')).toBe('Nuxt')
    expect(
      detectServiceKind('/usr/bin/java -cp app.jar org.springframework.boot.loader.JarLauncher'),
    ).toBe('Spring Boot')
    expect(detectServiceKind('/usr/bin/java -jar /proj/app.jar')).toBe('Java')
    expect(detectServiceKind('/usr/bin/python3 -m uvicorn main:app --reload')).toBe('Uvicorn')
    expect(detectServiceKind('/usr/bin/python3 manage.py runserver 0.0.0.0:8000')).toBe('Django')
  })

  it('recognizes runtimes, databases and falls back to the process name', () => {
    expect(detectServiceKind('/opt/homebrew/bin/node index.js', 'node')).toBe('Node')
    expect(detectServiceKind('/usr/bin/python3 -m http.server 8000', 'python3')).toBe('Python')
    expect(detectServiceKind('/usr/sbin/postgres -D /data', 'postgres')).toBe('PostgreSQL')
    expect(detectServiceKind('/usr/bin/redis-server *:6379', 'redis-server')).toBe('Redis')
    expect(detectServiceKind('my-server --port 9000', 'my-server')).toBe('my-server')
  })
})

describe('sessionEntryMatches', () => {
  const processes = [proc(8639, 1, 8639, START, '/Applications/WeChat.app/Contents/MacOS/WeChat')]

  it('accepts a registry entry whose group started around registration time', () => {
    expect(sessionEntryMatches({ pgid: 8639, startedAt: START / 1000 }, processes)).toBe(true)
  })

  it('rejects a recycled pgid whose new process started at a different time', () => {
    // 旧登记来自很久以前；pid/pgid 被系统复用给了新进程。
    expect(sessionEntryMatches({ pgid: 8639, startedAt: START / 1000 - 86_400 }, processes)).toBe(false)
  })

  it('rejects entries with no known start time', () => {
    const unknown = [proc(10, 1, 10, null, 'node')]
    expect(sessionEntryMatches({ pgid: 10, startedAt: START / 1000 }, unknown)).toBe(false)
  })
})

describe('planStop', () => {
  it('kills the whole session process group', () => {
    const processes = [
      proc(200, 1, 200, START, '/bin/bash -c npm run dev'),
      proc(201, 200, 200, START + 1000, 'node server.js'),
    ]
    expect(planStop({ pid: 201, pgid: 200, sessionPgid: 200 }, processes)).toEqual({
      pgid: 200,
      pids: [200, 201],
    })
  })

  it('kills the job group of a terminal service when it has its own group', () => {
    const processes = [
      proc(300, 100, 300, START, '/bin/zsh'),
      proc(350, 300, 350, START + 1000, 'npm run dev'),
      proc(351, 350, 350, START + 2000, 'node vite.js'),
    ]
    expect(planStop({ pid: 351, pgid: 350, terminalRootPid: 300 }, processes)).toEqual({
      pgid: 350,
      pids: [350, 351],
    })
  })

  it('kills only the listener subtree when it shares the terminal shell group', () => {
    const processes = [
      proc(300, 100, 300, START, '/bin/zsh'),
      proc(301, 300, 300, START + 1000, 'node server.js'),
      proc(302, 301, 300, START + 2000, 'node worker.js'),
    ]
    expect(planStop({ pid: 301, pgid: 300, terminalRootPid: 300 }, processes)).toEqual({
      pgid: null,
      pids: [301, 302],
    })
  })

  it('refuses to target the terminal shell itself or an unknown ownership', () => {
    const processes = [proc(300, 100, 300, START, '/bin/zsh')]
    expect(planStop({ pid: 300, pgid: 300, terminalRootPid: 300 }, processes)).toBeNull()
    expect(planStop({ pid: 300, pgid: 300 }, processes)).toBeNull()
  })
})

describe('ServiceScanner', () => {
  const lsof = lsofOf([201, 'node', '127.0.0.1', 5173], [201, 'node', '[::1]', 5174])

  it('attributes Agent session listeners, merges ports and detects the service kind', () => {
    const { scanner } = makeScanner({
      lsof,
      sessions: [
        {
          sessionId: 's1',
          entries: [{ pid: 200, pgid: 200, label: 'npm run dev', startedAt: START / 1000 }],
        },
      ],
      titles: { s1: '调试' },
      processes: [
        proc(200, 1, 200, START, '/bin/bash -c npm run dev'),
        proc(201, 200, 200, START + 1000, 'node /proj/node_modules/vite/bin/vite.js --port 5173'),
      ],
    })
    const snapshot = scanner.list()
    expect(snapshot.partial).toBe(false)
    expect(snapshot.services).toHaveLength(1)
    expect(snapshot.services[0]).toMatchObject({
      id: '201:5173,5174',
      ports: [5173, 5174],
      command: 'node',
      kind: 'Vite',
      commandLine: 'node /proj/node_modules/vite/bin/vite.js --port 5173',
      pid: 201,
      owner: { kind: 'session', sessionId: 's1', title: '调试', label: 'npm run dev' },
    })
  })

  it('attributes terminal listeners by process tree even when job control uses another pgid', () => {
    const { scanner } = makeScanner({
      lsof: lsofOf([351, 'node', '127.0.0.1', 5173]),
      terminals: [
        {
          id: 't1',
          name: '终端 · zsh',
          pid: 300,
          projectId: 'p1',
          projectName: '项目',
          createdAt: START,
        },
      ],
      processes: [
        proc(300, 100, 300, START + 500, '/bin/zsh'),
        proc(350, 300, 350, START + 1000, 'npm run dev'),
        proc(351, 350, 350, START + 2000, 'node /proj/node_modules/vite/bin/vite.js'),
      ],
    })
    const services = scanner.list().services
    expect(services).toHaveLength(1)
    expect(services[0]).toMatchObject({
      kind: 'Vite',
      owner: {
        kind: 'terminal',
        terminalId: 't1',
        name: '终端 · zsh',
        projectId: 'p1',
        projectName: '项目',
      },
    })
  })

  it('drops listeners attributed to a recycled pgid from a stale registry entry', () => {
    // 复现问题：旧会话登记的 pgid 8639 被 WeChat 复用，WeChat 的端口不应算进服务列表。
    const { scanner } = makeScanner({
      lsof: lsofOf([8639, 'WeChat', '127.0.0.1', 14013], [8639, 'WeChat', '127.0.0.1', 14016]),
      sessions: [
        {
          sessionId: 'old',
          entries: [
            { pid: 8639, pgid: 8639, label: 'ls node_modules', startedAt: START / 1000 - 86_400 },
          ],
        },
      ],
      titles: { old: '旧会话' },
      processes: [proc(8639, 1, 8639, START, '/Applications/WeChat.app/Contents/MacOS/WeChat')],
    })
    expect(scanner.list().services).toEqual([])
  })

  it('never lists Nioma internal or unrelated listeners', () => {
    const { scanner } = makeScanner({
      lsof: lsofOf([50, 'Electron', '127.0.0.1', 17890], [77, 'ControlCenter', '*', 7000]),
      processes: [
        proc(50, 1, 50, START, '/Applications/Nioma.app/Contents/MacOS/Nioma'),
        proc(77, 1, 77, START, '/System/Library/CoreServices/ControlCenter.app/Contents/MacOS/ControlCenter'),
      ],
    })
    expect(scanner.list().services).toEqual([])
  })

  it('drops terminal shell listeners themselves', () => {
    const { scanner } = makeScanner({
      lsof: lsofOf([300, 'zsh', '127.0.0.1', 9000]),
      terminals: [
        {
          id: 't1',
          name: '终端 · zsh',
          pid: 300,
          projectId: 'p1',
          projectName: '项目',
          createdAt: START,
        },
      ],
      processes: [proc(300, 100, 300, START + 500, '/bin/zsh')],
    })
    expect(scanner.list().services).toEqual([])
  })

  it('reports partial when the process table is unavailable', () => {
    const { scanner } = makeScanner({ lsof, processes: null })
    const snapshot = scanner.list()
    expect(snapshot.partial).toBe(true)
    expect(snapshot.services).toEqual([])
  })

  it('caches within the cache window and rescans when forced', () => {
    const execCalls = { count: 0 }
    const { scanner, tableCalls } = makeScanner({ lsof, processes: [], cacheMs: 2_000, execCalls })
    const first = scanner.list()
    expect(first.partial).toBe(false)
    scanner.list()
    expect(execCalls.count).toBe(1)
    expect(tableCalls()).toBe(1)
    scanner.list(true)
    expect(execCalls.count).toBe(2)
    expect(tableCalls()).toBe(2)
  })

  it('stops an Agent session service by signalling its process group', async () => {
    let marked = false
    const plans: Array<{ plan: StopPlan; signal: NodeJS.Signals }> = []
    const alive = new Set([200, 201])
    const { scanner } = makeScanner({
      lsof: lsofOf([201, 'node', '127.0.0.1', 3000]),
      sessions: [
        {
          sessionId: 's1',
          entries: [{ markStop: active => { marked = active }, pid: 200, pgid: 200, label: 'npm run dev', startedAt: START / 1000 }],
        },
      ],
      titles: { s1: '调试' },
      processes: [
        proc(200, 1, 200, START, '/bin/bash -c npm run dev'),
        proc(201, 200, 200, START + 1000, 'node server.js'),
      ],
      signal: (plan, signal) => {
        expect(marked).toBe(true)
        plans.push({ plan, signal })
        alive.clear()
      },
      alivePids: (pids) => pids.filter((pid) => alive.has(pid)),
      sleep: async () => undefined,
      stopGraceMs: 20,
    })

    await expect(scanner.stop({ pid: 201 })).resolves.toEqual({ pid: 201, stopped: true })
    expect(plans).toHaveLength(1)
    expect(plans[0]).toEqual({ plan: { pgid: 200, pids: [200, 201] }, signal: 'SIGTERM' })
  })

  it('escalates to SIGKILL when the process survives the grace period', async () => {
    const signals: NodeJS.Signals[] = []
    const alive = new Set([201])
    const { scanner } = makeScanner({
      lsof: lsofOf([201, 'node', '127.0.0.1', 3000]),
      sessions: [
        {
          sessionId: 's1',
          entries: [{ pid: 200, pgid: 200, label: 'npm run dev', startedAt: START / 1000 }],
        },
      ],
      titles: { s1: '调试' },
      processes: [
        proc(200, 1, 200, START, '/bin/bash -c npm run dev'),
        proc(201, 200, 200, START + 1000, 'node server.js'),
      ],
      signal: (_plan, signal) => {
        signals.push(signal)
        if (signal === 'SIGKILL') alive.clear()
      },
      alivePids: (pids) => pids.filter((pid) => alive.has(pid)),
      sleep: async () => undefined,
      stopGraceMs: 20,
    })

    await expect(scanner.stop({ pid: 201 })).resolves.toEqual({ pid: 201, stopped: true })
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
  })

  it('stops a terminal service without killing its terminal shell', async () => {
    const plans: Array<{ plan: StopPlan; signal: NodeJS.Signals }> = []
    const alive = new Set([300, 350, 351])
    const { scanner } = makeScanner({
      lsof: lsofOf([351, 'node', '127.0.0.1', 5173]),
      terminals: [
        {
          id: 't1',
          name: '终端 · zsh',
          pid: 300,
          projectId: 'p1',
          projectName: '项目',
          createdAt: START,
        },
      ],
      processes: [
        proc(300, 100, 300, START + 500, '/bin/zsh'),
        proc(350, 300, 350, START + 1000, 'npm run dev'),
        proc(351, 350, 350, START + 2000, 'node vite.js'),
      ],
      signal: (plan, signal) => {
        plans.push({ plan, signal })
        for (const pid of plan.pids) alive.delete(pid)
      },
      alivePids: (pids) => pids.filter((pid) => alive.has(pid)),
      sleep: async () => undefined,
      stopGraceMs: 20,
    })

    await expect(scanner.stop({ pid: 351 })).resolves.toEqual({ pid: 351, stopped: true })
    expect(plans[0]).toEqual({ plan: { pgid: 350, pids: [350, 351] }, signal: 'SIGTERM' })
    expect(alive.has(300)).toBe(true)
  })

  it('rejects stopping unknown or unowned services', async () => {
    const { scanner } = makeScanner({ lsof, processes: [] })
    await expect(scanner.stop({ pid: 201 })).rejects.toBeInstanceOf(ServiceStopError)
    await expect(scanner.stop({ pid: 201 })).rejects.toMatchObject({ code: 'SERVICE_NOT_FOUND' })
    await expect(scanner.stop({ pid: 0 })).rejects.toMatchObject({ code: 'SERVICE_NOT_FOUND' })
  })

  it('lists external services with the ancestor app name but cannot stop them', async () => {
    // 复现用户场景：在 Ghostty / WebStorm 里手动启动的 dev server。
    const { scanner } = makeScanner({
      lsof: lsofOf(
        [401, 'node', '127.0.0.1', 8080],
        [402, 'node', '127.0.0.1', 3000],
        [77, 'ControlCenter', '*', 7000],
      ),
      processes: [
        proc(400, 1, 400, START, '/Applications/Ghostty.app/Contents/MacOS/ghostty'),
        proc(401, 400, 401, START + 1000, 'bun start'),
        proc(
          402,
          403,
          402,
          START,
          '/Applications/WebStorm.app/Contents/plugins/node/node server.js',
        ),
        proc(403, 1, 403, START, '/Applications/WebStorm.app/Contents/MacOS/webstorm'),
        proc(77, 1, 77, START, '/System/Library/CoreServices/ControlCenter'),
      ],
    })
    const snapshot = scanner.list()
    // 列表按端口升序：3000 的 WebStorm 服务在前，8080 的 Ghostty 服务在后。
    expect(snapshot.services).toHaveLength(2)
    expect(snapshot.services[0]).toMatchObject({
      pid: 402,
      ports: [3000],
      kind: 'Node',
      owner: { kind: 'external', app: 'WebStorm' },
    })
    expect(snapshot.services[1]).toMatchObject({
      pid: 401,
      ports: [8080],
      kind: 'Bun',
      owner: { kind: 'external', app: 'Ghostty' },
    })
    // 外部服务不可停止：不在 targets 里，报 SERVICE_NOT_FOUND。
    await expect(scanner.stop({ pid: 401 })).rejects.toMatchObject({ code: 'SERVICE_NOT_FOUND' })
  })
})
