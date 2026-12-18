import { describe, expect, it } from 'vitest'
import {
  assembleServices,
  parseListenAddress,
  parseLsofListen,
  parseNetstatListen,
  scanListeningCells,
  ServiceScanner,
  type ExecFile,
  type ListenCell,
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
    expect(cells).toEqual([
      { pid: 303, command: 'node', address: '127.0.0.1', port: 8080 },
    ])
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

describe('assembleServices', () => {
  const cells: ListenCell[] = [
    { pid: 1, command: 'node', address: '127.0.0.1', port: 3000 },
    { pid: 1, command: 'node', address: '[::1]', port: 5173 },
    { pid: 2, command: 'python3', address: '127.0.0.1', port: 8000 },
    { pid: 3, command: 'other', address: '127.0.0.1', port: 9000 },
  ]
  const owner = (kind: 'session' | 'terminal') =>
    kind === 'session'
      ? ({ kind: 'session', sessionId: 's1', title: '调试', label: 'npm run dev' } as const)
      : ({ kind: 'terminal', terminalId: 't1', name: '终端', projectId: 'p1', projectName: '项目' } as const)

  it('merges ports per pid and keeps owners from the process group', () => {
    const result = assembleServices({
      cells,
      pgidOfPid: (pid) => (pid === 3 ? null : pid),
      ownerOfPgid: (pgid) => (pgid === 1 ? owner('session') : pgid === 2 ? owner('terminal') : null),
      now: () => 1_000,
    })
    const list = [...result.values()]
    expect(list).toHaveLength(2)
    const node = list.find((item) => item.pid === 1)
    expect(node?.ports).toEqual([3000, 5173])
    expect(node?.owner).toEqual(owner('session'))
    expect(node?.id).toBe('1:3000,5173')
    expect(node?.firstSeenAt).toBe(1_000)
    const python = list.find((item) => item.pid === 2)
    expect(python?.owner).toEqual(owner('terminal'))
  })

  it('drops ports whose pid or owner is unknown', () => {
    const result = assembleServices({
      cells,
      pgidOfPid: (pid) => pid,
      ownerOfPgid: () => null,
      now: () => 1_000,
    })
    expect(result.size).toBe(0)
  })

  it('inherits firstSeenAt from the previous scan and defaults unknown commands', () => {
    const result = assembleServices({
      cells: [{ pid: 1, command: '', address: '127.0.0.1', port: 3000 }],
      pgidOfPid: () => 1,
      ownerOfPgid: () => owner('session'),
      commandOfPid: () => 'node',
      previous: new Map([['1:3000', 500]]),
      now: () => 9_999,
    })
    const service = result.get('1:3000')
    expect(service?.command).toBe('node')
    expect(service?.firstSeenAt).toBe(500)
  })
})

describe('ServiceScanner', () => {
  function scanner(overrides: Partial<ConstructorParameters<typeof ServiceScanner>[0]> = {}) {
    return new ServiceScanner({
      sessionOwners: () => [
        { sessionId: 's1', entries: [{ pid: 10, pgid: 10, label: 'npm run dev' }] },
      ],
      sessionTitle: () => '调试',
      terminalOwners: () => [],
      selfService: () => null,
      platform: 'darwin',
      exec: () => ({
        status: 0,
        stdout: 'p10\ncnode\nf3\nn127.0.0.1:3000',
        stderr: '',
      }),
      pgidOfPid: (pid) => pid,
      now: () => 5_000,
      ...overrides,
    })
  }

  it('builds a snapshot for an owned process group and gates cache by time', () => {
    let calls = 0
    const instance = scanner({
      exec: () => {
        calls += 1
        return { status: 0, stdout: 'p10\ncnode\nf3\nn127.0.0.1:3000', stderr: '' }
      },
    })
    const first = instance.list()
    expect(first.services).toHaveLength(1)
    expect(first.services[0]).toMatchObject({
      ports: [3000],
      command: 'node',
      owner: { kind: 'session', sessionId: 's1', title: '调试', label: 'npm run dev' },
    })
    expect(first.partial).toBe(false)
    instance.list()
    expect(calls).toBe(1)
  })

  it('drops ports the scanner cannot attribute to a process group or owner', () => {
    const instance = scanner({
      exec: () => ({
        status: 0,
        stdout: 'p99\ncnode\nf3\nn127.0.0.1:9999\np10\ncnode\nf3\nn127.0.0.1:3000',
        stderr: '',
      }),
    })
    const first = instance.list()
    expect(first.services.map((service) => service.ports)).toEqual([[3000]])
  })

  it('adds the Nioma self service and reports partial scans', () => {
    const instance = scanner({
      selfService: () => ({ label: '外部接管 MCP 服务', port: 17890 }),
      exec: () => ({ status: null, stdout: '', stderr: '', error: new Error('ENOENT') }),
    })
    const snapshot = instance.list()
    expect(snapshot.partial).toBe(true)
    expect(snapshot.services).toHaveLength(1)
    expect(snapshot.services[0]).toMatchObject({
      ports: [17890],
      pid: 0,
      owner: { kind: 'nioma', label: '外部接管 MCP 服务' },
    })
  })

  it('maps terminal pids to the terminal owner', () => {
    const instance = scanner({
      sessionOwners: () => [],
      terminalOwners: () => [
        { id: 't1', name: '终端 · zsh', pid: 42, projectId: 'p1', projectName: '项目' },
      ],
      exec: () => ({ status: 0, stdout: 'p42\ncnode\nf3\nn127.0.0.1:4321', stderr: '' }),
      pgidOfPid: (pid) => pid,
    })
    const snapshot = instance.list()
    expect(snapshot.services[0]?.owner).toEqual({
      kind: 'terminal',
      terminalId: 't1',
      name: '终端 · zsh',
      projectId: 'p1',
      projectName: '项目',
    })
  })
})
