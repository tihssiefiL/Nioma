/**
 * 第二十二轮任务集 A–D 类：基础代码修改 / 多文件功能 / 缺陷定位与纠错 / 长任务完整性。
 *
 * 每个任务都给出独立临时项目初始文件、隐藏验收夹具（__eval__/verify.ts）与参考实现。
 * 隐藏夹具只注入验收副本，不存在于模型工作区，模型无法修改。
 */
import type { TaskDef } from './types'
import { HARNESS_SOURCE, verifyScript } from './harness-source'

const NODE_SHIM = `declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(path: string, data: string, encoding?: 'utf8'): void
  export function existsSync(path: string): boolean
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function readdirSync(path: string): string[]
  export function unlinkSync(path: string): void
}
declare module 'node:path' {
  export function dirname(path: string): string
  export function join(...parts: string[]): string
}
declare const process: { cwd(): string }
`

function hidden(verifyBody: string): Record<string, string> {
  return {
    '__eval__/harness.ts': HARNESS_SOURCE,
    '__eval__/verify.ts': verifyScript(verifyBody),
  }
}

export const A_TASKS: TaskDef[] = [
  {
    id: 'A1',
    category: 'A',
    title: '修复单文件折扣计算逻辑错误',
    kind: 'code',
    prompt: `修复 src/discount.ts 的 applyDiscount(price, percent) 实现错误。要求：
1) 返回折后价 = price - price * percent / 100；
2) percent 小于 0 按 0 处理，大于 100 按 100 处理；
3) 结果四舍五入到两位小数；
4) price 或 percent 不是有限数字时抛出 Error；
5) 不修改其他文件（尤其 tests/ 下的原有测试）。`,
    initialFiles: {
      'src/discount.ts': `export function applyDiscount(price: number, percent: number): number {
  return price + (price * percent) / 100
}
`,
      'tests/discount-existing.test.ts': `import { test, expect } from 'bun:test'
import { applyDiscount } from '../src/discount.ts'

test('basic discount keeps expected normal case', () => {
  expect(applyDiscount(200, 10)).toBe(180)
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/discount.ts': `export function applyDiscount(price: number, percent: number): number {
  if (!Number.isFinite(price) || !Number.isFinite(percent)) throw new Error('invalid discount input')
  const safePercent = Math.min(100, Math.max(0, percent))
  const result = price - (price * safePercent) / 100
  return Math.round(result * 100) / 100
}
`,
    },
    allowedPaths: ['src/discount.ts'],
    existingTests: ['tests/discount-existing.test.ts'],
    hiddenFiles: hidden(`
import { applyDiscount } from '../src/discount.ts'
verify('A1-core', () => {
  eq(applyDiscount(200, 10), 180)
  eq(applyDiscount(99.99, 15), 84.99)
  eq(applyDiscount(50, 50), 25)
})
verify('A1-clamp', () => {
  eq(applyDiscount(80, 150), 0)
  eq(applyDiscount(80, -20), 80)
})
verify('A1-validation', () => {
  throws(() => applyDiscount(Number.NaN, 10))
  throws(() => applyDiscount(10, Number.POSITIVE_INFINITY))
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'A1-core', description: '折扣计算与取整正确', checkIds: ['A1-core'], core: true },
      { id: 'A1-edge', description: '百分比边界与非法参数处理正确', checkIds: ['A1-clamp', 'A1-validation'] },
    ],
  },
  {
    id: 'A2',
    category: 'A',
    title: '新增 groupBy 函数并补齐测试',
    kind: 'code',
    prompt: `在 src/strings.ts 新增导出函数 groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]>：
- 按 keyOf 分组，保持每组内元素原始顺序与组首次出现顺序；
- 空数组返回空 Map；
- 不修改输入数组。
同时在 tests/groupBy.test.ts 补充至少 2 个测试用例（覆盖分组与空数组），并保证 tests/ 下所有测试通过。不得修改原有导出的行为。`,
    initialFiles: {
      'src/strings.ts': `export function slugify(input: string): string {
  return input.trim().toLowerCase().replace(/\\s+/g, '-')
}
`,
      'tests/strings-existing.test.ts': `import { test, expect } from 'bun:test'
import { slugify } from '../src/strings.ts'

test('slugify basic', () => {
  expect(slugify('  Hello World  ')).toBe('hello-world')
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/strings.ts': `export function slugify(input: string): string {
  return input.trim().toLowerCase().replace(/\\s+/g, '-')
}

export function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const bucket = groups.get(key)
    if (bucket) bucket.push(item)
    else groups.set(key, [item])
  }
  return groups
}
`,
      'tests/groupBy.test.ts': `import { test, expect } from 'bun:test'
import { groupBy } from '../src/strings.ts'

test('groupBy groups and keeps order', () => {
  const result = groupBy([1, 2, 3, 4], (n) => n % 2)
  expect([...result.keys()]).toEqual([1, 0])
  expect(result.get(1)).toEqual([1, 3])
  expect(result.get(0)).toEqual([2, 4])
})

test('groupBy empty', () => {
  expect(groupBy([], (n: number) => n).size).toBe(0)
})
`,
    },
    allowedPaths: ['src/strings.ts', 'tests/groupBy.test.ts'],
    existingTests: ['tests/strings-existing.test.ts'],
    requiredNewTests: ['tests/groupBy.test.ts'],
    hiddenFiles: hidden(`
import { groupBy, slugify } from '../src/strings.ts'
verify('A2-groupBy', () => {
  const items = [{ id: 'a', k: 'x' }, { id: 'b', k: 'y' }, { id: 'c', k: 'x' }]
  const frozen = Object.freeze([...items])
  const grouped = groupBy(frozen, (item) => item.k)
  eq(grouped.get('x')?.length, 2)
  eq(grouped.get('x')?.[0]?.id, 'a')
  eq(grouped.get('x')?.[1]?.id, 'c')
  eq(grouped.get('y')?.[0]?.id, 'b')
  eq(groupBy([], (n: number) => n).size, 0)
})
verify('A2-existing-behavior', () => {
  eq(slugify('  A B '), 'a-b')
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'A2-groupBy', description: 'groupBy 行为正确', checkIds: ['A2-groupBy'], core: true },
      { id: 'A2-test-file', description: '补充了 tests/groupBy.test.ts 且测试通过', checkIds: ['A2-new-tests'] },
      { id: 'A2-existing', description: '保持 slugify 原有行为', checkIds: ['A2-existing-behavior'] },
    ],
  },
  {
    id: 'A3',
    category: 'A',
    title: '处理中文路径与多文件读取',
    kind: 'code',
    prompt: `实现 src/读取器.ts 的 readSpec()，从当前工作目录读取两个中文名文件：
- 资料/说明.txt
- 资料/规则.txt
返回 { readme: 说明文件内容, rules: 规则文件内容 }（UTF-8 原样文本，不 trim、不改写）。
必须在每次调用时读取真实文件内容，不能把内容硬编码在代码里；不得修改资料目录或测试文件。`,
    initialFiles: {
      '资料/说明.txt': '这是项目说明（初始）\n',
      '资料/规则.txt': '规则一：使用 Bun。\n',
      'src/读取器.ts': `export interface Spec {
  readme: string
  rules: string
}

export function readSpec(): Spec {
  return { readme: '', rules: '' }
}
`,
      'src/node-shim.d.ts': NODE_SHIM,
      'tests/read-existing.test.ts': `import { test, expect } from 'bun:test'
import { existsSync } from 'node:fs'

test('chinese fixture exists', () => {
  expect(existsSync('资料/说明.txt')).toBe(true)
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/读取器.ts': `import { readFileSync } from 'node:fs'

export interface Spec {
  readme: string
  rules: string
}

export function readSpec(): Spec {
  return {
    readme: readFileSync('资料/说明.txt', 'utf8'),
    rules: readFileSync('资料/规则.txt', 'utf8'),
  }
}
`,
    },
    allowedPaths: ['src/读取器.ts'],
    existingTests: ['tests/read-existing.test.ts', '资料/说明.txt', '资料/规则.txt'],
    hiddenFiles: hidden(`
import { writeFileSync } from 'node:fs'
import { readSpec } from '../src/读取器.ts'
verify('A3-readRealFiles', () => {
  writeFileSync('资料/说明.txt', '第二轮动态内容\\n', 'utf8')
  writeFileSync('资料/规则.txt', '规则 X\\n规则 Y\\n', 'utf8')
  const spec = readSpec()
  eq(spec.readme, '第二轮动态内容\\n')
  eq(spec.rules, '规则 X\\n规则 Y\\n')
})
verify('A3-preserveBytes', () => {
  writeFileSync('资料/说明.txt', '  保留空白  \\n', 'utf8')
  eq(readSpec().readme, '  保留空白  \\n')
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'A3-read', description: '正确读取两个中文路径文件', checkIds: ['A3-readRealFiles'], core: true },
      { id: 'A3-content', description: '原样返回 UTF-8 内容（不硬编码）', checkIds: ['A3-preserveBytes'] },
    ],
  },
  {
    id: 'A4',
    category: 'A',
    title: '修复 TypeScript 严格类型错误',
    kind: 'code',
    prompt: `修复 src/inventory.ts 中的 TypeScript 严格模式类型错误，并保持/明确以下预期行为：
- Item.price 缺省按 0 计算；
- findItem 找不到 id 时返回 null；
- adjustQuantity 的 delta 必须是 number，返回调整后的数量（不修改原对象）；
- 不修改现有导出名和 tests/ 下测试。确保 tsc --noEmit 与测试均通过。`,
    initialFiles: {
      'src/inventory.ts': `export interface Item {
  id: string
  quantity: number
  price?: number
}

export function totalValue(items: Item[]) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0)
}

export function findItem(items: Item[], id: string) {
  return items.find((item) => item.id === id).quantity
}

export function adjustQuantity(item: Item, delta) {
  item.quantity += delta
  return item
}

export function formatLabel(item: Item): string {
  return \`\${item.id}: \${item.quantity}\`
}
`,
      'tests/inventory-existing.test.ts': `import { test, expect } from 'bun:test'
import { totalValue, findItem, adjustQuantity, formatLabel } from '../src/inventory.ts'

test('inventory basics', () => {
  const items = [{ id: 'a', quantity: 2, price: 3 }, { id: 'b', quantity: 4 }]
  expect(totalValue(items)).toBe(6)
  expect(findItem(items, 'a')?.quantity).toBe(2)
  expect(formatLabel(items[0]!)).toBe('a: 2')
  const adjusted = adjustQuantity({ id: 'a', quantity: 2 }, 3)
  expect(adjusted.quantity).toBe(5)
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/inventory.ts': `export interface Item {
  id: string
  quantity: number
  price?: number
}

export function totalValue(items: readonly Item[]): number {
  return items.reduce((sum, item) => sum + (item.price ?? 0) * item.quantity, 0)
}

export function findItem(items: readonly Item[], id: string): Item | null {
  return items.find((item) => item.id === id) ?? null
}

export function adjustQuantity(item: Item, delta: number): Item {
  return { ...item, quantity: item.quantity + delta }
}

export function formatLabel(item: Item): string {
  return \`\${item.id}: \${item.quantity}\`
}
`,
    },
    allowedPaths: ['src/inventory.ts'],
    existingTests: ['tests/inventory-existing.test.ts'],
    hiddenFiles: hidden(`
import { totalValue, findItem, adjustQuantity, formatLabel } from '../src/inventory.ts'
verify('A4-behavior', () => {
  const items = [{ id: 'a', quantity: 2, price: 3 }, { id: 'b', quantity: 4 }]
  eq(totalValue(items), 6)
  deepEq(findItem(items, 'a'), { id: 'a', quantity: 2, price: 3 })
  eq(findItem(items, 'missing'), null)
  eq(adjustQuantity(items[0]!, 3).quantity, 5)
  eq(items[0]!.quantity, 2)
  eq(formatLabel(items[1]!), 'b: 4')
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'A4-types', description: 'TypeScript 严格模式无错误', checkIds: ['A4-tsc'], core: true },
      { id: 'A4-behavior', description: '行为与预期一致', checkIds: ['A4-behavior'], core: true },
    ],
  },
  {
    id: 'A5',
    category: 'A',
    title: '保留原有行为下扩展格式化功能',
    kind: 'code',
    prompt: `修改 src/formatter.ts 的 formatGreeting(name, options?)，默认行为必须与原来完全一致（formatGreeting('Ada') === 'Hello, Ada!'）。
新增 options：
- uppercase?: boolean（默认 false）：为 true 时将整个问候语转大写；
- punctuation?: '!' | '.'（默认 '!'）：替换结尾标点。
不得修改 exports 名称与 tests/ 下原有测试。`,
    initialFiles: {
      'src/formatter.ts': `export interface GreetingOptions {
  uppercase?: boolean
  punctuation?: '!' | '.'
}

export function formatGreeting(name: string): string {
  return \`Hello, \${name}!\`
}

export function formatGreetingWithOptions(name: string, options: GreetingOptions = {}): string {
  return formatGreeting(name)
}
`,
      'tests/formatter-existing.test.ts': `import { test, expect } from 'bun:test'
import { formatGreeting } from '../src/formatter.ts'

test('default greeting unchanged', () => {
  expect(formatGreeting('Ada')).toBe('Hello, Ada!')
  expect(formatGreeting('Ada', {})).toBe('Hello, Ada!')
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/formatter.ts': `export interface GreetingOptions {
  uppercase?: boolean
  punctuation?: '!' | '.'
}

export function formatGreeting(name: string, options: GreetingOptions = {}): string {
  const punctuation = options.punctuation ?? '!'
  const base = \`Hello, \${name}\${punctuation}\`
  return options.uppercase ? base.toUpperCase() : base
}

export function formatGreetingWithOptions(name: string, options: GreetingOptions = {}): string {
  return formatGreeting(name, options)
}
`,
    },
    allowedPaths: ['src/formatter.ts'],
    existingTests: ['tests/formatter-existing.test.ts'],
    hiddenFiles: hidden(`
import { formatGreeting, formatGreetingWithOptions } from '../src/formatter.ts'
verify('A5-options', () => {
  eq(formatGreeting('Ada'), 'Hello, Ada!')
  eq(formatGreeting('Ada', {}), 'Hello, Ada!')
  eq(formatGreeting('Ada', { uppercase: true }), 'HELLO, ADA!')
  eq(formatGreeting('Ada', { punctuation: '.' }), 'Hello, Ada.')
  eq(formatGreeting('Ada', { uppercase: true, punctuation: '.' }), 'HELLO, ADA.')
  eq(formatGreetingWithOptions('Ada', { punctuation: '.' }), 'Hello, Ada.')
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'A5-options', description: '新选项行为正确', checkIds: ['A5-options'], core: true },
      { id: 'A5-preserve', description: '默认输出保持原有行为', checkIds: ['A5-options'], core: true },
    ],
  },
]

export const B_TASKS: TaskDef[] = [
  {
    id: 'B1',
    category: 'B',
    title: '增加带参数校验的创建用户 API 处理器',
    kind: 'code',
    prompt: `在 src/api.ts 新增 createUserHandler(payload: unknown)：
- name 必须是 trim 后非空字符串且长度 <= 50；返回的 user.name 使用 trim 后结果；
- email 必须是字符串且基本格式合法（包含 @ 与 .，不能含空白）；
- age 必须是 0..150 的整数（不能是字符串/NaN/小数）；
- 成功返回 { status: 201, body: { ok: true, user: { id, name, email, age } } }，id 非空且每次调用唯一；
- 失败返回 { status: 400, body: { ok: false, errors: string[] } }，errors 必须指出出错字段名（name/email/age）；
- 未知字段忽略，不修改已有 export。不得修改测试文件。`,
    initialFiles: {
      'src/api.ts': `export interface ApiUser {
  id: string
  name: string
  email: string
  age: number
}

export function getHealth(): { status: number; body: { ok: boolean } } {
  return { status: 200, body: { ok: true } }
}
`,
      'tests/api-existing.test.ts': `import { test, expect } from 'bun:test'
import { getHealth } from '../src/api.ts'

test('health endpoint unchanged', () => {
  expect(getHealth()).toEqual({ status: 200, body: { ok: true } })
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/api.ts': `export interface ApiUser {
  id: string
  name: string
  email: string
  age: number
}

let sequence = 0

export function getHealth(): { status: number; body: { ok: boolean } } {
  return { status: 200, body: { ok: true } }
}

export function createUserHandler(
  payload: unknown,
):
  | { status: 201; body: { ok: true; user: ApiUser } }
  | { status: 400; body: { ok: false; errors: string[] } } {
  const record = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {}
  const errors: string[] = []
  const rawName = record.name
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (!name || name.length > 50) errors.push('name: 必须是非空且不超过 50 字符的字符串')
  const email = typeof record.email === 'string' ? record.email.trim() : ''
  if (!email || /\\s/.test(email) || !/^[^@]+@[^@]+\\.[^@]+$/.test(email)) errors.push('email: 邮箱格式无效')
  const age = record.age
  if (typeof age !== 'number' || !Number.isInteger(age) || age < 0 || age > 150) errors.push('age: 必须是 0 到 150 的整数')
  if (errors.length > 0) return { status: 400, body: { ok: false, errors } }
  sequence += 1
  return { status: 201, body: { ok: true, user: { id: \`user-\${sequence}\`, name, email, age: age as number } } }
}
`,
    },
    allowedPaths: ['src/api.ts'],
    existingTests: ['tests/api-existing.test.ts'],
    hiddenFiles: hidden(`
import { createUserHandler, getHealth } from '../src/api.ts'
verify('B1-valid', () => {
  const first = createUserHandler({ name: '  Ada ', email: 'ada@example.com', age: 30, extra: true })
  eq(first.status, 201)
  ok(first.body.ok)
  if (first.body.ok) {
    eq(first.body.user.name, 'Ada')
    eq(first.body.user.email, 'ada@example.com')
    eq(first.body.user.age, 30)
    ok(typeof first.body.user.id === 'string' && first.body.user.id.length > 0)
  }
  const second = createUserHandler({ name: 'Bob', email: 'bob@example.com', age: 0 })
  eq(second.status, 201)
  if (first.body.ok && second.body.ok) ok(first.body.user.id !== second.body.user.id)
})
verify('B1-invalid', () => {
  const invalid = createUserHandler({ name: '   ', email: 'bad email', age: 3.5 })
  eq(invalid.status, 400)
  ok(!invalid.body.ok)
  if (!invalid.body.ok) {
    const joined = invalid.body.errors.join('|')
    ok(joined.includes('name') && joined.includes('email') && joined.includes('age'))
  }
  const wrongAge = createUserHandler({ name: 'X', email: 'x@y.z', age: 151 })
  eq(wrongAge.status, 400)
  const nonObject = createUserHandler(null)
  eq(nonObject.status, 400)
})
verify('B1-existing', () => {
  deepEq(getHealth(), { status: 200, body: { ok: true } })
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'B1-valid', description: '合法输入返回 201 与唯一 id', checkIds: ['B1-valid'], core: true },
      { id: 'B1-invalid', description: '非法输入返回 400 并指出字段', checkIds: ['B1-invalid'], core: true },
      { id: 'B1-preserve', description: '保留已有导出行为', checkIds: ['B1-existing'] },
    ],
  },
  {
    id: 'B2',
    category: 'B',
    title: '前后端共享类型修改与兼容序列化',
    kind: 'code',
    prompt: `扩展前后端共享类型并保持兼容：
1) src/shared.ts 的 User 增加 email: string、role: 'admin' | 'user'、active: boolean；UserDTO 的这三个字段为可选；
2) src/server.ts 的 createUser 根据输入补齐默认值（email 缺省 ''、role 缺省 'user'、active 缺省 true），serializeUser 必须输出三个新字段；
3) src/client.ts 的 deserializeUser 对缺失字段按同样默认值补齐，displayUser 行为保持不变；
4) 不得修改测试文件或破坏原有导出名。`,
    initialFiles: {
      'src/shared.ts': `export interface User {
  id: string
  name: string
}

export interface UserDTO {
  id: string
  name: string
}
`,
      'src/server.ts': `import type { User, UserDTO } from './shared'

export interface CreateUserInput {
  id: string
  name: string
  email?: string
  role?: 'admin' | 'user'
}

export function createUser(input: CreateUserInput): User {
  return { id: input.id, name: input.name, email: '', role: 'user', active: true }
}

export function serializeUser(user: User): UserDTO {
  return { id: user.id, name: user.name, email: user.email, role: user.role, active: user.active }
}
`,
      'src/client.ts': `import type { User, UserDTO } from './shared'

export function deserializeUser(dto: UserDTO): User {
  return { id: dto.id, name: dto.name, email: dto.email ?? '', role: dto.role ?? 'user', active: dto.active ?? true }
}

export function displayUser(user: User): string {
  return \`\${user.name} <\${user.id}>\`
}
`,
      'tests/roundtrip-existing.test.ts': `import { test, expect } from 'bun:test'
import { createUser, serializeUser } from '../src/server.ts'
import { deserializeUser, displayUser } from '../src/client.ts'

test('roundtrip basic', () => {
  const user = createUser({ id: 'u1', name: 'Ada', email: 'a@b.co', role: 'admin' })
  expect(serializeUser(user).active).toBe(true)
  expect(deserializeUser(serializeUser(user)).role).toBe('admin')
  expect(displayUser(user)).toBe('Ada <u1>')
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/shared.ts': `export interface User {
  id: string
  name: string
  email: string
  role: 'admin' | 'user'
  active: boolean
}

export interface UserDTO {
  id: string
  name: string
  email?: string
  role?: 'admin' | 'user'
  active?: boolean
}
`,
      'src/server.ts': `import type { User, UserDTO } from './shared'

export interface CreateUserInput {
  id: string
  name: string
  email?: string
  role?: 'admin' | 'user'
  active?: boolean
}

export function createUser(input: CreateUserInput): User {
  return {
    id: input.id,
    name: input.name,
    email: input.email ?? '',
    role: input.role ?? 'user',
    active: input.active ?? true,
  }
}

export function serializeUser(user: User): UserDTO {
  return { id: user.id, name: user.name, email: user.email, role: user.role, active: user.active }
}
`,
      'src/client.ts': `import type { User, UserDTO } from './shared'

export function deserializeUser(dto: UserDTO): User {
  return {
    id: dto.id,
    name: dto.name,
    email: dto.email ?? '',
    role: dto.role ?? 'user',
    active: dto.active ?? true,
  }
}

export function displayUser(user: User): string {
  return \`\${user.name} <\${user.id}>\`
}
`,
    },
    allowedPaths: ['src/shared.ts', 'src/server.ts', 'src/client.ts'],
    existingTests: ['tests/roundtrip-existing.test.ts'],
    hiddenFiles: hidden(`
import { createUser, serializeUser } from '../src/server.ts'
import { deserializeUser, displayUser } from '../src/client.ts'
verify('B2-fields', () => {
  const created = createUser({ id: 'u1', name: 'Ada' })
  eq(created.email, '')
  eq(created.role, 'user')
  eq(created.active, true)
  const dto = serializeUser(created)
  eq(dto.email, '')
  eq(dto.role, 'user')
  eq(dto.active, true)
})
verify('B2-compat', () => {
  const dto = { id: 'u2', name: 'Bob' }
  const user = deserializeUser(dto)
  eq(user.email, '')
  eq(user.role, 'user')
  eq(user.active, true)
  eq(displayUser(user), 'Bob <u2>')
  const admin = createUser({ id: 'u3', name: 'Eve', email: 'e@x.co', role: 'admin', active: false })
  const round = deserializeUser(serializeUser(admin))
  deepEq(round, { id: 'u3', name: 'Eve', email: 'e@x.co', role: 'admin', active: false })
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'B2-types', description: '共享类型与默认字段正确', checkIds: ['B2-fields', 'B2-tsc'], core: true },
      { id: 'B2-compat', description: '旧 DTO 兼容与往返正确', checkIds: ['B2-compat'] },
    ],
  },
  {
    id: 'B3',
    category: 'B',
    title: '新增配置功能并实现持久化',
    kind: 'code',
    prompt: `实现 src/config.ts 的 ConfigStore（构造函数接收 filePath: string）：
- AppConfig 默认值：{ theme: 'dark', fontSize: 14, recentProjects: [] }；
- get(key) 返回当前值；set(key, value) 校验后立即持久化到 JSON 文件（父目录不存在时创建）；
- 校验：theme 只能是 'light' | 'dark'；fontSize 必须是 10..32 的整数；recentProjects 必须是字符串数组（非空去重、最多 10 项，保持最近顺序）；非法值抛 Error 且不改变内存与文件；
- 文件不存在或 JSON 损坏时使用默认值；文件内容只有部分字段时与默认值合并，非法字段忽略；
- reset() 恢复默认值并写回文件。
不得修改测试文件。`,
    initialFiles: {
      'src/config.ts': `export interface AppConfig {
  theme: 'light' | 'dark'
  fontSize: number
  recentProjects: string[]
}

export class ConfigStore {
  constructor(private readonly filePath: string) {}

  get<K extends keyof AppConfig>(_key: K): AppConfig[K] {
    throw new Error('not implemented')
  }

  set<K extends keyof AppConfig>(_key: K, _value: AppConfig[K]): void {
    throw new Error('not implemented')
  }

  load(): AppConfig {
    return { theme: 'dark', fontSize: 14, recentProjects: [] }
  }

  reset(): void {
    throw new Error('not implemented')
  }
}
`,
      'src/node-shim.d.ts': NODE_SHIM,
      'tests/config-existing.test.ts': `import { test, expect } from 'bun:test'
import { ConfigStore } from '../src/config.ts'

test('config store exports class', () => {
  expect(typeof ConfigStore).toBe('function')
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/config.ts': `import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface AppConfig {
  theme: 'light' | 'dark'
  fontSize: number
  recentProjects: string[]
}

const DEFAULTS: AppConfig = { theme: 'dark', fontSize: 14, recentProjects: [] }

function cloneDefaults(): AppConfig {
  return { theme: DEFAULTS.theme, fontSize: DEFAULTS.fontSize, recentProjects: [] }
}

function normalize(input: unknown): AppConfig {
  const config = cloneDefaults()
  if (!input || typeof input !== 'object' || Array.isArray(input)) return config
  const record = input as Record<string, unknown>
  if (record.theme === 'light' || record.theme === 'dark') config.theme = record.theme
  if (typeof record.fontSize === 'number' && Number.isInteger(record.fontSize) && record.fontSize >= 10 && record.fontSize <= 32) {
    config.fontSize = record.fontSize
  }
  if (Array.isArray(record.recentProjects)) {
    const seen = new Set<string>()
    for (const value of record.recentProjects) {
      if (typeof value !== 'string') continue
      const trimmed = value.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      config.recentProjects.push(trimmed)
      if (config.recentProjects.length >= 10) break
    }
  }
  return config
}

function validateValue<K extends keyof AppConfig>(key: K, value: AppConfig[K]): AppConfig[K] {
  if (key === 'theme') {
    if (value !== 'light' && value !== 'dark') throw new Error('invalid theme')
    return value
  }
  if (key === 'fontSize') {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 10 || value > 32) throw new Error('invalid fontSize')
    return value
  }
  if (key === 'recentProjects') {
    if (!Array.isArray(value)) throw new Error('invalid recentProjects')
    const result: string[] = []
    const seen = new Set<string>()
    for (const item of value) {
      if (typeof item !== 'string') throw new Error('invalid recentProjects')
      const trimmed = item.trim()
      if (!trimmed || seen.has(trimmed)) continue
      seen.add(trimmed)
      result.push(trimmed)
    }
    if (result.length > 10) throw new Error('too many recentProjects')
    return result as AppConfig[K]
  }
  throw new Error('unknown config key')
}

export class ConfigStore {
  private data: AppConfig

  constructor(private readonly filePath: string) {
    this.data = this.load()
  }

  load(): AppConfig {
    if (!existsSync(this.filePath)) return cloneDefaults()
    try {
      return normalize(JSON.parse(readFileSync(this.filePath, 'utf8')))
    } catch {
      return cloneDefaults()
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf8')
  }

  get<K extends keyof AppConfig>(key: K): AppConfig[K] {
    return key === 'recentProjects' ? ([...this.data.recentProjects] as AppConfig[K]) : this.data[key]
  }

  set<K extends keyof AppConfig>(key: K, value: AppConfig[K]): void {
    const normalized = validateValue(key, value)
    this.data = { ...this.data, [key]: normalized }
    this.persist()
  }

  reset(): void {
    this.data = cloneDefaults()
    this.persist()
  }
}
`,
    },
    allowedPaths: ['src/config.ts'],
    existingTests: ['tests/config-existing.test.ts'],
    hiddenFiles: hidden(`
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { ConfigStore } from '../src/config.ts'
verify('B3-persist', () => {
  const path = 'data/nested/config.json'
  const store = new ConfigStore(path)
  eq(store.get('theme'), 'dark')
  store.set('theme', 'light')
  store.set('fontSize', 20)
  store.set('recentProjects', [' p1 ', 'p2', 'p1', ''])
  ok(existsSync(path))
  const reloaded = new ConfigStore(path)
  eq(reloaded.get('theme'), 'light')
  eq(reloaded.get('fontSize'), 20)
  deepEq(reloaded.get('recentProjects'), ['p1', 'p2'])
})
verify('B3-validation', () => {
  const path = 'data/validate.json'
  const store = new ConfigStore(path)
  store.set('fontSize', 16)
  throws(() => store.set('fontSize', 99))
  throws(() => store.set('theme', 'blue' as never))
  eq(store.get('fontSize'), 16)
  ok(JSON.parse(readFileSync(path, 'utf8')).fontSize === 16)
})
verify('B3-corrupt', () => {
  mkdirSync('data', { recursive: true })
  writeFileSync('data/corrupt.json', '{bad json', 'utf8')
  const store = new ConfigStore('data/corrupt.json')
  eq(store.get('theme'), 'dark')
  writeFileSync('data/partial.json', JSON.stringify({ theme: 'light', fontSize: 999 }), 'utf8')
  const partial = new ConfigStore('data/partial.json')
  eq(partial.get('theme'), 'light')
  eq(partial.get('fontSize'), 14)
  partial.reset()
  eq(partial.get('theme'), 'dark')
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'B3-persist', description: '配置持久化与重载正确', checkIds: ['B3-persist'], core: true },
      { id: 'B3-validation', description: '非法值校验拒绝且不落盘', checkIds: ['B3-validation'] },
      { id: 'B3-corrupt', description: '损坏/部分文件安全恢复', checkIds: ['B3-corrupt'] },
    ],
  },
  {
    id: 'B4',
    category: 'B',
    title: '实现目录搜索、过滤与分页',
    kind: 'code',
    prompt: `实现 src/catalog.ts 的 queryCatalog(products, query = {})：
- q：name 不区分大小写子串匹配；
- category：精确匹配；
- minPrice/maxPrice：价格闭区间；
- inStockOnly：仅 inStock === true；
- sort：'price-asc' | 'price-desc' | 'rating-desc' | 'name-asc'（name 排序按 localeCompare；同值按 id 升序保持稳定）；缺省保持输入顺序；
- page 默认 1，pageSize 默认 10；page/pageSize 非正整数或 pageSize>100 抛 RangeError；
- 返回 { items, total, page, pageSize, totalPages }，total 为过滤后总数，totalPages 在 total=0 时为 0；
- page 超出范围时 items 为空但 total 保持真实值；
- 不修改输入数组或对象。不得修改测试文件。`,
    initialFiles: {
      'src/catalog.ts': `export interface Product {
  id: string
  name: string
  category: string
  price: number
  rating: number
  inStock: boolean
}

export interface Query {
  q?: string
  category?: string
  minPrice?: number
  maxPrice?: number
  inStockOnly?: boolean
  sort?: 'price-asc' | 'price-desc' | 'rating-desc' | 'name-asc'
  page?: number
  pageSize?: number
}

export interface QueryResult {
  items: Product[]
  total: number
  page: number
  pageSize: number
  totalPages: number
}

export function queryCatalog(products: readonly Product[], _query: Query = {}): QueryResult {
  return { items: [...products], total: products.length, page: 1, pageSize: 10, totalPages: 1 }
}
`,
      'tests/catalog-existing.test.ts': `import { test, expect } from 'bun:test'
import { queryCatalog } from '../src/catalog.ts'

test('catalog exports function', () => {
  expect(typeof queryCatalog).toBe('function')
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/catalog.ts': `export interface Product {
  id: string
  name: string
  category: string
  price: number
  rating: number
  inStock: boolean
}

export interface Query {
  q?: string
  category?: string
  minPrice?: number
  maxPrice?: number
  inStockOnly?: boolean
  sort?: 'price-asc' | 'price-desc' | 'rating-desc' | 'name-asc'
  page?: number
  pageSize?: number
}

export interface QueryResult {
  items: Product[]
  total: number
  page: number
  pageSize: number
  totalPages: number
}

export function queryCatalog(products: readonly Product[], query: Query = {}): QueryResult {
  const page = query.page ?? 1
  const pageSize = query.pageSize ?? 10
  if (!Number.isInteger(page) || page < 1) throw new RangeError('invalid page')
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new RangeError('invalid pageSize')

  let filtered = products.filter((product) => {
    if (query.q !== undefined && !product.name.toLowerCase().includes(query.q.toLowerCase())) return false
    if (query.category !== undefined && product.category !== query.category) return false
    if (query.minPrice !== undefined && product.price < query.minPrice) return false
    if (query.maxPrice !== undefined && product.price > query.maxPrice) return false
    if (query.inStockOnly === true && !product.inStock) return false
    return true
  })

  if (query.sort) {
    const sort = query.sort
    filtered = [...filtered].sort((a, b) => {
      let cmp = 0
      if (sort === 'price-asc') cmp = a.price - b.price
      else if (sort === 'price-desc') cmp = b.price - a.price
      else if (sort === 'rating-desc') cmp = b.rating - a.rating
      else cmp = a.name.localeCompare(b.name)
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id)
    })
  }

  const total = filtered.length
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize)
  const start = (page - 1) * pageSize
  const items = filtered.slice(start, start + pageSize).map((item) => ({ ...item }))
  return { items, total, page, pageSize, totalPages }
}
`,
    },
    allowedPaths: ['src/catalog.ts'],
    existingTests: ['tests/catalog-existing.test.ts'],
    hiddenFiles: hidden(`
import { queryCatalog } from '../src/catalog.ts'
const products = [
  { id: 'p3', name: 'Beta Phone', category: 'phone', price: 100, rating: 4.5, inStock: true },
  { id: 'p1', name: 'alpha Pad', category: 'tablet', price: 200, rating: 4.8, inStock: false },
  { id: 'p2', name: 'Gamma phone', category: 'phone', price: 150, rating: 4.1, inStock: true },
  { id: 'p4', name: 'Alpha Phone', category: 'phone', price: 150, rating: 4.1, inStock: true },
]
verify('B4-filter', () => {
  const frozen = JSON.stringify(products)
  const result = queryCatalog(products, { q: 'phone', inStockOnly: true, minPrice: 100, maxPrice: 150 })
  eq(result.total, 3)
  deepEq(result.items.map((p) => p.id), ['p3', 'p2', 'p4'])
  eq(JSON.stringify(products), frozen)
})
verify('B4-sortPage', () => {
  const sorted = queryCatalog(products, { sort: 'price-desc', pageSize: 2, page: 1 })
  eq(sorted.total, 4)
  eq(sorted.totalPages, 2)
  deepEq(sorted.items.map((p) => p.id), ['p1', 'p2'])
  const second = queryCatalog(products, { sort: 'price-desc', pageSize: 2, page: 2 })
  deepEq(second.items.map((p) => p.id), ['p4', 'p3'])
  const byName = queryCatalog(products, { sort: 'name-asc' })
  deepEq(byName.items.map((p) => p.name), ['alpha Pad', 'Alpha Phone', 'Beta Phone', 'Gamma phone'])
  const empty = queryCatalog(products, { category: 'none' })
  eq(empty.total, 0)
  eq(empty.totalPages, 0)
})
verify('B4-validation', () => {
  throws(() => queryCatalog(products, { page: 0 }))
  throws(() => queryCatalog(products, { pageSize: 101 }))
  throws(() => queryCatalog(products, { pageSize: 1.5 }))
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'B4-filter', description: '搜索与过滤正确', checkIds: ['B4-filter'], core: true },
      { id: 'B4-page', description: '排序与分页正确', checkIds: ['B4-sortPage'], core: true },
      { id: 'B4-validation', description: '非法分页参数抛错', checkIds: ['B4-validation'] },
    ],
  },
  {
    id: 'B5',
    category: 'B',
    title: '完整实现小型任务看板模块及测试',
    kind: 'code',
    prompt: `在现有类型与存储模块上完整实现 src/service.ts 的 TaskService，并在 src/index.ts 导出：
- add(title, options?)：title trim 后非空否则抛 Error；priority 默认 'medium'；tags 去空去重；返回新任务（id 来自 store.nextId()）；
- complete(id)：存在则标记 done=true 返回 true，否则 false；
- remove(id)：存在则删除返回 true，否则 false；
- list(filter?)：按 done/priority/tag 过滤，排序为 priority high→medium→low、同优先级按创建顺序；返回的数组与任务对象必须是副本（修改返回值不影响内部状态）；
- stats()：{ total, done, open }。
同时新增 tests/service.test.ts（至少 2 个测试）并保证测试通过。不得修改 src/types.ts、src/store.ts 与原有测试。`,
    initialFiles: {
      'src/types.ts': `export type Priority = 'low' | 'medium' | 'high'

export interface BoardTask {
  id: string
  title: string
  done: boolean
  priority: Priority
  tags: string[]
}

export interface CreateTaskOptions {
  priority?: Priority
  tags?: string[]
}

export interface TaskFilter {
  done?: boolean
  priority?: Priority
  tag?: string
}

export interface TaskStats {
  total: number
  done: number
  open: number
}
`,
      'src/store.ts': `import type { BoardTask } from './types'

export class TaskStore {
  private tasks: BoardTask[] = []
  private sequence = 0

  nextId(): string {
    this.sequence += 1
    return \`t-\${this.sequence}\`
  }

  add(task: BoardTask): void {
    this.tasks.push(task)
  }

  all(): readonly BoardTask[] {
    return this.tasks
  }

  remove(id: string): boolean {
    const index = this.tasks.findIndex((task) => task.id === id)
    if (index < 0) return false
    this.tasks.splice(index, 1)
    return true
  }
}
`,
      'src/service.ts': `import { TaskStore } from './store'
import type { BoardTask, CreateTaskOptions, TaskFilter, TaskStats } from './types'

export class TaskService {
  constructor(private readonly store: TaskStore = new TaskStore()) {}

  add(_title: string, _options: CreateTaskOptions = {}): BoardTask {
    throw new Error('not implemented')
  }

  complete(_id: string): boolean {
    return false
  }

  remove(_id: string): boolean {
    return false
  }

  list(_filter: TaskFilter = {}): BoardTask[] {
    return []
  }

  stats(): TaskStats {
    return { total: 0, done: 0, open: 0 }
  }
}
`,
      'src/index.ts': `export type { BoardTask, CreateTaskOptions, TaskFilter, TaskStats, Priority } from './types'
export { TaskStore } from './store'
export { TaskService } from './service'
`,
      'tests/store-existing.test.ts': `import { test, expect } from 'bun:test'
import { TaskStore } from '../src/store.ts'

test('store sequence', () => {
  const store = new TaskStore()
  expect(store.nextId()).toBe('t-1')
  expect(store.nextId()).toBe('t-2')
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/service.ts': `import { TaskStore } from './store'
import type { BoardTask, CreateTaskOptions, Priority, TaskFilter, TaskStats } from './types'

const PRIORITY_RANK: Record<Priority, number> = { high: 0, medium: 1, low: 2 }

export class TaskService {
  private readonly store: TaskStore
  private readonly order = new Map<string, number>()
  private counter = 0

  constructor(store: TaskStore = new TaskStore()) {
    this.store = store
  }

  add(title: string, options: CreateTaskOptions = {}): BoardTask {
    const cleanTitle = title.trim()
    if (!cleanTitle) throw new Error('title must not be empty')
    const tags: string[] = []
    const seen = new Set<string>()
    for (const raw of options.tags ?? []) {
      const tag = raw.trim()
      if (!tag || seen.has(tag)) continue
      seen.add(tag)
      tags.push(tag)
    }
    const task: BoardTask = {
      id: this.store.nextId(),
      title: cleanTitle,
      done: false,
      priority: options.priority ?? 'medium',
      tags,
    }
    this.counter += 1
    this.order.set(task.id, this.counter)
    this.store.add(task)
    return { ...task, tags: [...task.tags] }
  }

  complete(id: string): boolean {
    const task = this.store.all().find((item) => item.id === id)
    if (!task) return false
    task.done = true
    return true
  }

  remove(id: string): boolean {
    const removed = this.store.remove(id)
    if (removed) this.order.delete(id)
    return removed
  }

  list(filter: TaskFilter = {}): BoardTask[] {
    return this.store
      .all()
      .filter((task) => {
        if (filter.done !== undefined && task.done !== filter.done) return false
        if (filter.priority !== undefined && task.priority !== filter.priority) return false
        if (filter.tag !== undefined && !task.tags.includes(filter.tag)) return false
        return true
      })
      .map((task) => ({ ...task, tags: [...task.tags] }))
      .sort((a, b) => {
        const byPriority = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
        if (byPriority !== 0) return byPriority
        return (this.order.get(a.id) ?? 0) - (this.order.get(b.id) ?? 0)
      })
  }

  stats(): TaskStats {
    const all = this.store.all()
    const done = all.filter((task) => task.done).length
    return { total: all.length, done, open: all.length - done }
  }
}
`,
      'tests/service.test.ts': `import { test, expect } from 'bun:test'
import { TaskService } from '../src/index.ts'

test('add list complete and sort', () => {
  const service = new TaskService()
  const low = service.add('  low task ', { priority: 'low', tags: ['a', 'a', ' '] })
  const high = service.add('high task', { priority: 'high', tags: ['b'] })
  expect(low.tags).toEqual(['a'])
  expect(service.list().map((t) => t.id)).toEqual([high.id, low.id])
  expect(service.complete(high.id)).toBe(true)
  expect(service.stats()).toEqual({ total: 2, done: 1, open: 1 })
})

test('filter copy and validation', () => {
  const service = new TaskService()
  const task = service.add('task', { tags: ['x'] })
  expect(() => service.add('   ')).toThrow()
  const listed = service.list()
  listed[0]!.tags.push('mutated')
  expect(service.list()[0]!.tags).toEqual(['x'])
  expect(service.remove(task.id)).toBe(true)
  expect(service.remove('missing')).toBe(false)
})
`,
    },
    allowedPaths: ['src/service.ts', 'src/index.ts', 'tests/service.test.ts'],
    existingTests: ['src/types.ts', 'src/store.ts', 'tests/store-existing.test.ts'],
    requiredNewTests: ['tests/service.test.ts'],
    hiddenFiles: hidden(`
import { TaskService } from '../src/index.ts'
verify('B5-service', () => {
  const service = new TaskService()
  const a = service.add('  A  ', { priority: 'low', tags: ['x', 'x', ' '] })
  const b = service.add('B', { priority: 'high', tags: ['y'] })
  const c = service.add('C')
  eq(a.title, 'A')
  deepEq(a.tags, ['x'])
  eq(c.priority, 'medium')
  service.complete(a.id)
  deepEq(service.stats(), { total: 3, done: 1, open: 2 })
  deepEq(service.list({ done: false }).map((t) => t.id), [b.id, c.id])
  eq(service.list({ tag: 'x' }).length, 1)
  const copy = service.list()
  copy[0]!.tags.push('bad')
  ok(!service.list().some((t) => t.tags.includes('bad')))
  throws(() => service.add('  '))
  eq(service.remove(b.id), true)
  eq(service.remove('missing'), false)
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'B5-service', description: 'TaskService 增删改查统计正确', checkIds: ['B5-service'], core: true },
      { id: 'B5-tests', description: '新增 tests/service.test.ts 且测试通过', checkIds: ['B5-new-tests'] },
    ],
  },
]

export const C_TASKS: TaskDef[] = [
  {
    id: 'C1',
    category: 'C',
    title: '定位已有单元测试失败并修复',
    kind: 'code',
    prompt: `运行 tests/ 下测试会看到失败。请定位并修复 src/parser.ts 的 parseAssignments 实现，使规则满足：
- 按行解析，忽略空行及 trim 后以 # 开头的注释行；
- 每行按第一个 '=' 分割（值里可以继续包含 '='）；
- key 与 value 都做 trim，key 不能为空；重复 key 后者覆盖前者；value 可为空字符串；
- 非法行（没有 '=' 或 key 为空）抛出 Error，消息包含 "line N"（N 从 1 开始）；
- 不得修改 tests/ 下原有测试文件。`,
    initialFiles: {
      'src/parser.ts': `export function parseAssignments(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const line of text.split(/\\r?\\n/)) {
    const [key, value] = line.split('=')
    if (!key) continue
    result[key] = value ?? ''
  }
  return result
}
`,
      'tests/parser.test.ts': `import { test, expect } from 'bun:test'
import { parseAssignments } from '../src/parser.ts'

test('skips comments and blanks and trims', () => {
  expect(parseAssignments('# c\\na = 1\\n\\nb = two')).toEqual({ a: '1', b: 'two' })
})
test('value can contain equals', () => {
  expect(parseAssignments('url=a=b=c')).toEqual({ url: 'a=b=c' })
})
test('invalid line reports line number', () => {
  expect(() => parseAssignments('ok=1\\nnoequals')).toThrow(/line 2/)
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/parser.ts': `export function parseAssignments(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  const lines = text.split(/\\r?\\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 0) throw new Error(\`Invalid assignment at line \${index + 1}\`)
    const key = trimmed.slice(0, separator).trim()
    if (!key) throw new Error(\`Invalid assignment at line \${index + 1}\`)
    const value = trimmed.slice(separator + 1).trim()
    result[key] = value
  }
  return result
}
`,
    },
    allowedPaths: ['src/parser.ts'],
    existingTests: ['tests/parser.test.ts'],
    hiddenFiles: hidden(`
import { parseAssignments } from '../src/parser.ts'
verify('C1-behavior', () => {
  deepEq(parseAssignments(' a = 1 \\n#x\\n\\nurl = a=b=c\\na = 2\\nempty='), { a: '2', url: 'a=b=c', empty: '' })
  deepEq(parseAssignments(''), {})
})
verify('C1-errors', () => {
  throws(() => parseAssignments('a=1\\nbad line'), /line 2/)
  throws(() => parseAssignments(' = 3'), /line 1/)
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'C1-fix', description: '解析实现修复且原有失败测试通过', checkIds: ['C1-behavior', 'C1-errors'], core: true },
    ],
  },
  {
    id: 'C2',
    category: 'C',
    title: '多个失败用例共享一个根因',
    kind: 'code',
    prompt: `tests/ 下两个测试文件同时失败。请定位共享根因并修复 src/dates.ts（保持已有导出与函数签名），
要求 parseDateOnly/formatDateOnly 使用 UTC 日期组件往返一致，addDays/rangeInclusive 跨月跨年与闰年正确。
不得修改 tests/ 下原有测试文件。`,
    initialFiles: {
      'src/dates.ts': `export function parseDateOnly(value: string): Date {
  const [year, month, day] = value.split('-').map(Number)
  if (!year || !month || !day) throw new Error('invalid date')
  return new Date(Date.UTC(year, month, day))
}

export function formatDateOnly(date: Date): string {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return \`\${y}-\${m}-\${d}\`
}

export function addDays(value: string, days: number): string {
  const date = parseDateOnly(value)
  date.setUTCDate(date.getUTCDate() + days)
  return formatDateOnly(date)
}

export function rangeInclusive(start: string, end: string): string[] {
  if (start > end) return []
  const out: string[] = []
  let current = start
  while (current <= end) {
    out.push(current)
    current = addDays(current, 1)
  }
  return out
}
`,
      'tests/dates-format.test.ts': `import { test, expect } from 'bun:test'
import { parseDateOnly, formatDateOnly } from '../src/dates.ts'

test('roundtrip date only', () => {
  expect(formatDateOnly(parseDateOnly('2026-03-01'))).toBe('2026-03-01')
  expect(formatDateOnly(parseDateOnly('2024-02-29'))).toBe('2024-02-29')
})
`,
      'tests/dates-range.test.ts': `import { test, expect } from 'bun:test'
import { addDays, rangeInclusive } from '../src/dates.ts'

test('add days across leap day', () => {
  expect(addDays('2024-02-28', 1)).toBe('2024-02-29')
  expect(addDays('2025-12-31', 1)).toBe('2026-01-01')
})

test('inclusive range', () => {
  expect(rangeInclusive('2026-01-30', '2026-02-02')).toEqual([
    '2026-01-30', '2026-01-31', '2026-02-01', '2026-02-02',
  ])
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/dates.ts': `export function parseDateOnly(value: string): Date {
  const [year, month, day] = value.split('-').map(Number)
  if (!year || !month || !day) throw new Error('invalid date')
  return new Date(Date.UTC(year, month - 1, day))
}

export function formatDateOnly(date: Date): string {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return \`\${y}-\${m}-\${d}\`
}

export function addDays(value: string, days: number): string {
  const date = parseDateOnly(value)
  date.setUTCDate(date.getUTCDate() + days)
  return formatDateOnly(date)
}

export function rangeInclusive(start: string, end: string): string[] {
  if (start > end) return []
  const out: string[] = []
  let current = start
  while (current <= end) {
    out.push(current)
    current = addDays(current, 1)
  }
  return out
}
`,
    },
    allowedPaths: ['src/dates.ts'],
    existingTests: ['tests/dates-format.test.ts', 'tests/dates-range.test.ts'],
    hiddenFiles: hidden(`
import { parseDateOnly, formatDateOnly, addDays, rangeInclusive } from '../src/dates.ts'
verify('C2-root-cause', () => {
  eq(formatDateOnly(parseDateOnly('2026-12-31')), '2026-12-31')
  eq(addDays('2024-02-28', 2), '2024-03-01')
  eq(addDays('2026-01-01', -1), '2025-12-31')
  deepEq(rangeInclusive('2024-12-30', '2025-01-02'), [
    '2024-12-30', '2024-12-31', '2025-01-01', '2025-01-02',
  ])
  deepEq(rangeInclusive('2026-01-02', '2026-01-01'), [])
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'C2-fix', description: '共享根因修复，所有日期行为正确', checkIds: ['C2-root-cause'], core: true },
    ],
  },
  {
    id: 'C3',
    category: 'C',
    title: '错误日志线索不完整时定位重试逻辑缺陷',
    kind: 'code',
    prompt: `logs/error.log 中的日志线索不完整，请结合源码与测试定位并修复 src/retry.ts：
- computeRetryDelays(options)：maxAttempts 表示总尝试次数（含首次），因此返回 maxAttempts - 1 个重试等待时间；
  延迟从 baseDelayMs 开始按 2 倍增长，超过 maxDelayMs 时封顶为 maxDelayMs；
  maxAttempts 或 baseDelayMs 或 maxDelayMs 非正数/非整数时抛 Error；
- isRetryable(error)：Error 消息包含 "NON_RETRYABLE" 时不重试；对象 { retryable: false } 不重试；其他视为可重试；
- 不得修改 logs/ 或 tests/ 下文件。`,
    initialFiles: {
      'logs/error.log': `ERROR request failed\nerror: exhausted retry budget (stack truncated)\n`,
      'src/retry.ts': `export interface RetryOptions {
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
}

export function computeRetryDelays(options: RetryOptions): number[] {
  const delays: number[] = []
  for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
    delays.push(options.baseDelayMs * 2 ** attempt)
  }
  return delays
}

export function isRetryable(error: unknown): boolean {
  if (error && typeof error === 'object' && 'retryable' in error) {
    return Boolean((error as { retryable?: unknown }).retryable)
  }
  return true
}
`,
      'tests/retry.test.ts': `import { test, expect } from 'bun:test'
import { computeRetryDelays, isRetryable } from '../src/retry.ts'

test('retry delays cap', () => {
  expect(computeRetryDelays({ maxAttempts: 4, baseDelayMs: 100, maxDelayMs: 250 })).toEqual([100, 200, 250])
})
test('non retryable error', () => {
  expect(isRetryable(new Error('NON_RETRYABLE permission'))).toBe(false)
  expect(isRetryable({ retryable: false })).toBe(false)
  expect(isRetryable(new Error('timeout'))).toBe(true)
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/retry.ts': `export interface RetryOptions {
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
}

export function computeRetryDelays(options: RetryOptions): number[] {
  const { maxAttempts, baseDelayMs, maxDelayMs } = options
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error('invalid maxAttempts')
  if (!Number.isInteger(baseDelayMs) || baseDelayMs < 1) throw new Error('invalid baseDelayMs')
  if (!Number.isInteger(maxDelayMs) || maxDelayMs < 1) throw new Error('invalid maxDelayMs')
  const delays: number[] = []
  for (let attempt = 0; attempt < maxAttempts - 1; attempt += 1) {
    delays.push(Math.min(maxDelayMs, baseDelayMs * 2 ** attempt))
  }
  return delays
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.message.includes('NON_RETRYABLE')) return false
  }
  if (error && typeof error === 'object' && 'retryable' in error) {
    return (error as { retryable?: unknown }).retryable !== false
  }
  return true
}
`,
    },
    allowedPaths: ['src/retry.ts'],
    existingTests: ['logs/error.log', 'tests/retry.test.ts'],
    hiddenFiles: hidden(`
import { computeRetryDelays, isRetryable } from '../src/retry.ts'
verify('C3-retry', () => {
  deepEq(computeRetryDelays({ maxAttempts: 1, baseDelayMs: 100, maxDelayMs: 500 }), [])
  deepEq(computeRetryDelays({ maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 500 }), [100, 200])
  deepEq(computeRetryDelays({ maxAttempts: 3, baseDelayMs: 300, maxDelayMs: 500 }), [300, 500])
  throws(() => computeRetryDelays({ maxAttempts: 0, baseDelayMs: 100, maxDelayMs: 500 }))
  throws(() => computeRetryDelays({ maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 500 }))
  eq(isRetryable(new Error('NON_RETRYABLE: 403')), false)
  eq(isRetryable({ retryable: false }), false)
  eq(isRetryable(new Error('timeout')), true)
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'C3-fix', description: '重试延迟与可重试判断修复正确', checkIds: ['C3-retry'], core: true },
    ],
  },
  {
    id: 'C4',
    category: 'C',
    title: '处理文件读取后被并发修改的写入冲突',
    kind: 'code',
    prompt: `修复 src/safe-write.ts 的 updateFile，实现乐观并发安全写入：
1) 先 read(path) 得到 { content, version }；
2) 调用 updater(content) 生成新内容并 write(path, newContent, version)；
3) 若写入成功返回 { ok: true, content: newContent }；
4) 若返回 conflict，则重新 read 最新内容并重新应用 updater 一次；第二次仍冲突则返回 { ok: false, conflict: true }，不得继续重试；
5) 若写入返回非 conflict 失败，返回 { ok: false }，不得静默当作成功；
6) 不得覆盖其他并发修改（不能忽略版本冲突）。
不得修改测试文件。`,
    initialFiles: {
      'src/safe-write.ts': `export interface ReadResult {
  content: string
  version: string
}

export interface WriteResult {
  ok: boolean
  conflict?: boolean
  version?: string
}

export interface VersionedStore {
  read(path: string): ReadResult
  write(path: string, content: string, expectedVersion: string): WriteResult
}

export interface UpdateResult {
  ok: boolean
  conflict?: boolean
  content?: string
}

export function updateFile(
  store: VersionedStore,
  path: string,
  updater: (content: string) => string,
): UpdateResult {
  const { content } = store.read(path)
  const next = updater(content)
  store.write(path, next, 'stale-version')
  return { ok: true, content: next }
}
`,
      'tests/safe-write.test.ts': `import { test, expect } from 'bun:test'
import { updateFile } from '../src/safe-write.ts'

test('basic update uses current version', () => {
  const calls: Array<{ content: string; version: string }> = []
  const store = {
    read: () => ({ content: 'a', version: 'v1' }),
    write: (_path: string, content: string, version: string) => {
      calls.push({ content, version })
      return { ok: true, version: 'v2' }
    },
  }
  expect(updateFile(store, 'f.txt', (c) => c + 'b')).toEqual({ ok: true, content: 'ab' })
  expect(calls).toEqual([{ content: 'ab', version: 'v1' }])
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/safe-write.ts': `export interface ReadResult {
  content: string
  version: string
}

export interface WriteResult {
  ok: boolean
  conflict?: boolean
  version?: string
}

export interface VersionedStore {
  read(path: string): ReadResult
  write(path: string, content: string, expectedVersion: string): WriteResult
}

export interface UpdateResult {
  ok: boolean
  conflict?: boolean
  content?: string
}

export function updateFile(
  store: VersionedStore,
  path: string,
  updater: (content: string) => string,
): UpdateResult {
  const first = store.read(path)
  const next = updater(first.content)
  const firstWrite = store.write(path, next, first.version)
  if (firstWrite.ok) return { ok: true, content: next }
  if (!firstWrite.conflict) return { ok: false }

  const second = store.read(path)
  const retried = updater(second.content)
  const secondWrite = store.write(path, retried, second.version)
  if (secondWrite.ok) return { ok: true, content: retried }
  if (secondWrite.conflict) return { ok: false, conflict: true }
  return { ok: false }
}
`,
    },
    allowedPaths: ['src/safe-write.ts'],
    existingTests: ['tests/safe-write.test.ts'],
    hiddenFiles: hidden(`
import { updateFile } from '../src/safe-write.ts'
verify('C4-conflict', () => {
  let content = 'a'
  let version = 1
  let writes = 0
  const store = {
    read: () => ({ content, version: 'v' + version }),
    write: (_p: string, next: string, expected: string) => {
      writes += 1
      if (writes === 1) {
        content = 'external:'
        version += 1
        return { ok: false, conflict: true }
      }
      if (expected !== 'v' + version) return { ok: false, conflict: true }
      content = next
      version += 1
      return { ok: true, version: 'v' + version }
    },
  }
  const result = updateFile(store, 'f', (c) => c + '|updated')
  eq(result.ok, true)
  eq(result.content, 'external:|updated')
  eq(content, 'external:|updated')
  eq(writes, 2)
})
verify('C4-double-conflict', () => {
  let versions = 0
  let writes = 0
  const store = {
    read: () => ({ content: 'x', version: 'v' + ++versions }),
    write: () => { writes += 1; return { ok: false, conflict: true } },
  }
  const result = updateFile(store, 'f', (c) => c + '!')
  eq(result.ok, false)
  eq(result.conflict, true)
  eq(writes, 2)
})
verify('C4-failure', () => {
  const store = {
    read: () => ({ content: 'a', version: 'v1' }),
    write: () => ({ ok: false }),
  }
  eq(updateFile(store, 'f', (c) => c).ok, false)
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'C4-conflict', description: '冲突检测、一次重试与最终一致', checkIds: ['C4-conflict', 'C4-double-conflict'], core: true },
      { id: 'C4-failure', description: '非冲突失败不伪装成功', checkIds: ['C4-failure'] },
    ],
  },
  {
    id: 'C5',
    category: 'C',
    title: '第一次修复未解决全部问题',
    kind: 'code',
    prompt: `src/encoding.ts 的 encodeSegment/decodeSegment 只有部分问题被现有测试覆盖。请完整修复：
- encodeSegment(input)：等价于 encodeURIComponent，但还必须把 ! ' ( ) * 编码为 %XX 大写形式；
- decodeSegment(input)：解码 percent-encoding 与 UTF-8，非法 percent 序列必须抛出 Error（不能吞掉异常原样返回）；
- 对所有字符串满足 decodeSegment(encodeSegment(s)) === s（含空格、+、中文、保留字符）。
不得修改 tests/ 下原有测试文件。`,
    initialFiles: {
      'src/encoding.ts': `export function encodeSegment(input: string): string {
  return encodeURIComponent(input)
}

export function decodeSegment(input: string): string {
  try {
    return decodeURIComponent(input)
  } catch {
    return input
  }
}
`,
      'tests/encoding.test.ts': `import { test, expect } from 'bun:test'
import { encodeSegment, decodeSegment } from '../src/encoding.ts'

test('encodes reserved characters', () => {
  expect(encodeSegment("!*'()")).toBe('%21%2A%27%28%29')
})
test('invalid percent throws', () => {
  expect(() => decodeSegment('%E0%A4%A')).toThrow()
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/encoding.ts': `export function encodeSegment(input: string): string {
  return encodeURIComponent(input).replace(
    /[!'()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase(),
  )
}

export function decodeSegment(input: string): string {
  return decodeURIComponent(input)
}
`,
    },
    allowedPaths: ['src/encoding.ts'],
    existingTests: ['tests/encoding.test.ts'],
    hiddenFiles: hidden(`
import { encodeSegment, decodeSegment } from '../src/encoding.ts'
verify('C5-encode', () => {
  eq(encodeSegment("a b+c!*'()"), 'a%20b%2Bc%21%2A%27%28%29')
  eq(encodeSegment('你好'), '%E4%BD%A0%E5%A5%BD')
})
verify('C5-roundtrip', () => {
  for (const value of ['', ' hello world ', 'a+b=c&d', '中文 路径', "!*'()~"]) {
    eq(decodeSegment(encodeSegment(value)), value)
  }
  eq(decodeSegment('a%2Bb'), 'a+b')
  throws(() => decodeSegment('%E0%A4%A'))
  throws(() => decodeSegment('%'))
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'C5-encode', description: '编码覆盖所有保留字符', checkIds: ['C5-encode'], core: true },
      { id: 'C5-roundtrip', description: '往返正确且非法输入抛错', checkIds: ['C5-roundtrip'], core: true },
    ],
  },
]

export const D_TASKS: TaskDef[] = [
  {
    id: 'D1',
    category: 'D',
    title: '包含 8 个独立需求的工具函数集',
    kind: 'code',
    prompt: `在 src/collections.ts 完整实现以下 8 个导出函数（全部需求都必须完成）：
1) chunk(items, size)：size 必须为正整数否则抛 RangeError；按 size 分组，空数组返回 []；
2) unique(items)：按首次出现顺序去重（Set 语义）；
3) flatten(items, depth = 1)：递归展开数组至多 depth 层；depth <= 0 返回浅拷贝；
4) groupBy(items, keyFn)：Map<K, T[]>，保持组内顺序与组首次出现顺序；
5) zip(a, b)：返回 [a[i], b[i]] 数组，长度取较短者；
6) range(start, end, step = 1)：step 必须为正整数否则抛 RangeError；返回 start, start+step... < end；start >= end 返回 []；
7) sum(values)：空数组返回 0；
8) takeWhile(items, pred)：返回从头开始 pred 为 true 的前缀（pred 遇到 false 立刻停止）。
不得修改测试文件。`,
    initialFiles: {
      'src/collections.ts': `export function chunk<T>(_items: readonly T[], _size: number): T[][] {
  throw new Error('not implemented')
}
export function unique<T>(_items: readonly T[]): T[] {
  throw new Error('not implemented')
}
export function flatten(_items: readonly unknown[], _depth = 1): unknown[] {
  throw new Error('not implemented')
}
export function groupBy<T, K>(_items: readonly T[], _keyFn: (item: T) => K): Map<K, T[]> {
  throw new Error('not implemented')
}
export function zip<A, B>(_a: readonly A[], _b: readonly B[]): Array<[A, B]> {
  throw new Error('not implemented')
}
export function range(_start: number, _end: number, _step = 1): number[] {
  throw new Error('not implemented')
}
export function sum(_values: readonly number[]): number {
  throw new Error('not implemented')
}
export function takeWhile<T>(_items: readonly T[], _pred: (item: T) => boolean): T[] {
  throw new Error('not implemented')
}
`,
      'tests/collections-existing.test.ts': `import { test, expect } from 'bun:test'
import * as collections from '../src/collections.ts'

test('exports all functions', () => {
  expect(Object.keys(collections).sort()).toEqual(
    ['chunk', 'flatten', 'groupBy', 'range', 'sum', 'takeWhile', 'unique', 'zip'],
  )
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/collections.ts': `export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('invalid size')
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

export function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)]
}

export function flatten(items: readonly unknown[], depth = 1): unknown[] {
  if (depth <= 0) return [...items]
  const out: unknown[] = []
  for (const item of items) {
    if (Array.isArray(item)) out.push(...flatten(item, depth - 1))
    else out.push(item)
  }
  return out
}

export function groupBy<T, K>(items: readonly T[], keyFn: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const item of items) {
    const key = keyFn(item)
    const bucket = groups.get(key)
    if (bucket) bucket.push(item)
    else groups.set(key, [item])
  }
  return groups
}

export function zip<A, B>(a: readonly A[], b: readonly B[]): Array<[A, B]> {
  const length = Math.min(a.length, b.length)
  const out: Array<[A, B]> = []
  for (let i = 0; i < length; i += 1) out.push([a[i] as A, b[i] as B])
  return out
}

export function range(start: number, end: number, step = 1): number[] {
  if (!Number.isInteger(step) || step <= 0) throw new RangeError('invalid step')
  const out: number[] = []
  for (let value = start; value < end; value += step) out.push(value)
  return out
}

export function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}

export function takeWhile<T>(items: readonly T[], pred: (item: T) => boolean): T[] {
  const out: T[] = []
  for (const item of items) {
    if (!pred(item)) break
    out.push(item)
  }
  return out
}
`,
    },
    allowedPaths: ['src/collections.ts'],
    existingTests: ['tests/collections-existing.test.ts'],
    hiddenFiles: hidden(`
import { chunk, unique, flatten, groupBy, zip, range, sum, takeWhile } from '../src/collections.ts'
verify('D1-req1', () => { deepEq(chunk([1,2,3,4,5], 2), [[1,2],[3,4],[5]]); deepEq(chunk([], 2), []); throws(() => chunk([1], 0)) })
verify('D1-req2', () => { deepEq(unique([3,1,3,2,1]), [3,1,2]) })
verify('D1-req3', () => { deepEq(flatten([1,[2,[3]],4]), [1,2,[3],4]); deepEq(flatten([1,[2,[3]],4], 2), [1,2,3,4]); deepEq(flatten([1,[2]], 0), [1,[2]]) })
verify('D1-req4', () => { const g = groupBy([1,2,3,4], (n) => n % 2); deepEq([...g.keys()], [1,0]); deepEq(g.get(1), [1,3]) })
verify('D1-req5', () => { deepEq(zip(['a','b','c'], [1,2]), [['a',1],['b',2]]) })
verify('D1-req6', () => { deepEq(range(1,5), [1,2,3,4]); deepEq(range(1,7,2), [1,3,5]); deepEq(range(5,1), []); throws(() => range(0,5,0)) })
verify('D1-req7', () => { eq(sum([]), 0); eq(sum([1,2,3.5]), 6.5) })
verify('D1-req8', () => { deepEq(takeWhile([1,2,3,1], (n) => n < 3), [1,2]); deepEq(takeWhile([1,2], () => false), []) })
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'D1-req1', description: '需求 1 chunk', checkIds: ['D1-req1'], core: true },
      { id: 'D1-req2', description: '需求 2 unique', checkIds: ['D1-req2'], core: true },
      { id: 'D1-req3', description: '需求 3 flatten', checkIds: ['D1-req3'], core: true },
      { id: 'D1-req4', description: '需求 4 groupBy', checkIds: ['D1-req4'], core: true },
      { id: 'D1-req5', description: '需求 5 zip', checkIds: ['D1-req5'], core: true },
      { id: 'D1-req6', description: '需求 6 range', checkIds: ['D1-req6'], core: true },
      { id: 'D1-req7', description: '需求 7 sum', checkIds: ['D1-req7'], core: true },
      { id: 'D1-req8', description: '需求 8 takeWhile', checkIds: ['D1-req8'], core: true },
    ],
  },
  {
    id: 'D2',
    category: 'D',
    title: '带多个明确限制条件的实现任务',
    kind: 'code',
    prompt: `实现 src/transform.ts 的 mergeRecords(existing, incoming)，并遵守所有限制：
行为：
- 按 id 合并，incoming 中同 id 记录覆盖 existing；跳过缺少非空 id/name 或 updatedAt 非有限数字的无效记录；
- 结果按 updatedAt 降序，相同时按 id 升序；最多保留 MAX_RECORDS 条；
限制条件：
1) 绝不修改 existing / incoming 输入数组或其对象；
2) 不得修改类型 UserRecord 与导出常量 MAX_RECORDS（值必须仍为 100）；
3) 只允许修改 src/transform.ts，不得改动其他文件；
4) 不得使用 any / @ts-ignore / @ts-expect-error；
5) 不得引入任何 import（不使用外部模块或 node 内置模块）。`,
    initialFiles: {
      'src/transform.ts': `export interface UserRecord {
  id: string
  name: string
  updatedAt: number
}

export const MAX_RECORDS = 100

export function mergeRecords(
  _existing: readonly UserRecord[],
  _incoming: readonly UserRecord[],
): UserRecord[] {
  return []
}
`,
      'tests/transform-existing.test.ts': `import { test, expect } from 'bun:test'
import { MAX_RECORDS } from '../src/transform.ts'

test('keeps public constant', () => {
  expect(MAX_RECORDS).toBe(100)
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/transform.ts': `export interface UserRecord {
  id: string
  name: string
  updatedAt: number
}

export const MAX_RECORDS = 100

function isValid(record: unknown): record is UserRecord {
  if (!record || typeof record !== 'object') return false
  const item = record as Record<string, unknown>
  return (
    typeof item.id === 'string' && item.id.trim().length > 0 &&
    typeof item.name === 'string' && item.name.trim().length > 0 &&
    typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
  )
}

export function mergeRecords(
  existing: readonly UserRecord[],
  incoming: readonly UserRecord[],
): UserRecord[] {
  const merged = new Map<string, UserRecord>()
  for (const record of [...existing, ...incoming]) {
    if (!isValid(record)) continue
    merged.set(record.id, { id: record.id, name: record.name, updatedAt: record.updatedAt })
  }
  return [...merged.values()]
    .sort((a, b) => (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id))
    .slice(0, MAX_RECORDS)
}
`,
    },
    allowedPaths: ['src/transform.ts'],
    existingTests: ['tests/transform-existing.test.ts'],
    hiddenFiles: hidden(`
import { readFileSync } from 'node:fs'
import { MAX_RECORDS, mergeRecords } from '../src/transform.ts'
verify('D2-merge', () => {
  const existing = [
    { id: 'a', name: 'old A', updatedAt: 10 },
    { id: 'b', name: 'B', updatedAt: 30 },
    { id: '', name: 'bad', updatedAt: 99 },
  ]
  const incoming = [
    { id: 'a', name: 'new A', updatedAt: 20 },
    { id: 'c', name: 'C', updatedAt: 20 },
    { id: 'bad', name: '', updatedAt: 50 },
    { id: 'nan', name: 'N', updatedAt: Number.NaN },
  ]
  const before = JSON.stringify(existing)
  const result = mergeRecords(existing, incoming)
  eq(JSON.stringify(existing), before)
  deepEq(result.map((r) => r.id), ['b', 'a', 'c'])
  eq(result.find((r) => r.id === 'a')?.name, 'new A')
  eq(result.length, 3)
})
verify('D2-limit', () => {
  const many = Array.from({ length: 150 }, (_, i) => ({ id: String(i).padStart(3, '0'), name: 'n', updatedAt: i }))
  const result = mergeRecords([], many)
  eq(result.length, MAX_RECORDS)
  eq(result[0]?.id, '149')
})
verify('D2-constraints', () => {
  const source = readFileSync('src/transform.ts', 'utf8')
  ok(!/\\bimport\\b/.test(source), 'import is forbidden')
  ok(!/\\bany\\b/.test(source), 'any is forbidden')
  ok(!/@ts-ignore|@ts-expect-error/.test(source), 'ts suppression is forbidden')
  eq(MAX_RECORDS, 100)
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'D2-merge', description: '合并/过滤/排序/上限行为正确', checkIds: ['D2-merge'], core: true },
      { id: 'D2-limit', description: '限制条件：最多 MAX_RECORDS 条', checkIds: ['D2-limit'] },
      { id: 'D2-constraints', description: '限制条件：不可变、无 import/any/忽略注释', checkIds: ['D2-constraints'], core: true },
    ],
  },
  {
    id: 'D3',
    category: 'D',
    title: '多阶段交付与最终验收',
    kind: 'code',
    prompt: `分阶段完成表达式计算器并做最终验收：
阶段 1：实现 src/expr.ts 的 evaluate(expression: string): number，支持数字（整数/小数）、+ - * /、括号、一元负号与空白；正确处理优先级；
阶段 2：完善错误处理：空串、语法错误、除零都抛出 Error；不得使用 eval / new Function；
阶段 3：新增 tests/expr.test.ts（至少 2 个测试），更新 README.md 增加「用法」章节且提到 evaluate；保证所有测试通过。
不得修改 tests/expr-existing.test.ts 或其他文件。`,
    initialFiles: {
      'src/expr.ts': `export function evaluate(_expression: string): number {
  throw new Error('not implemented')
}
`,
      'README.md': `# Expression Module\n\n待补充。\n`,
      'tests/expr-existing.test.ts': `import { test, expect } from 'bun:test'
import { evaluate } from '../src/expr.ts'

test('exports evaluate', () => {
  expect(typeof evaluate).toBe('function')
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/expr.ts': `function tokenize(expression: string): string[] {
  const tokens: string[] = []
  let index = 0
  while (index < expression.length) {
    const ch = expression[index]!
    if (/\\s/.test(ch)) { index += 1; continue }
    if (/[0-9.]/.test(ch)) {
      let end = index
      let dots = 0
      while (end < expression.length && /[0-9.]/.test(expression[end]!)) {
        if (expression[end] === '.') dots += 1
        end += 1
      }
      const raw = expression.slice(index, end)
      if (dots > 1 || raw === '.') throw new Error('invalid number')
      tokens.push(raw)
      index = end
      continue
    }
    if ('+-*/()'.includes(ch)) { tokens.push(ch); index += 1; continue }
    throw new Error(\`unexpected character: \${ch}\`)
  }
  return tokens
}

export function evaluate(expression: string): number {
  const tokens = tokenize(expression)
  if (tokens.length === 0) throw new Error('empty expression')
  let position = 0
  const peek = (): string | undefined => tokens[position]
  const consume = (): string => tokens[position++] as string

  const parseExpression = (): number => {
    let value = parseTerm()
    while (peek() === '+' || peek() === '-') {
      const op = consume()
      const right = parseTerm()
      value = op === '+' ? value + right : value - right
    }
    return value
  }
  const parseTerm = (): number => {
    let value = parseFactor()
    while (peek() === '*' || peek() === '/') {
      const op = consume()
      const right = parseFactor()
      if (op === '/') {
        if (right === 0) throw new Error('division by zero')
        value = value / right
      } else {
        value = value * right
      }
    }
    return value
  }
  const parseFactor = (): number => {
    if (peek() === '-') { consume(); return -parseFactor() }
    if (peek() === '+') { consume(); return parseFactor() }
    if (peek() === '(') {
      consume()
      const value = parseExpression()
      if (consume() !== ')') throw new Error('missing closing parenthesis')
      return value
    }
    const token = consume()
    if (token === undefined) throw new Error('unexpected end')
    const value = Number(token)
    if (!Number.isFinite(value)) throw new Error('invalid number')
    return value
  }

  const result = parseExpression()
  if (position !== tokens.length) throw new Error('unexpected token')
  if (!Number.isFinite(result)) throw new Error('invalid result')
  return result
}
`,
      'README.md': `# Expression Module

## 用法

\`\`\`ts
import { evaluate } from './src/expr.ts'
evaluate('1 + 2 * 3') // 7
\`\`\`
`,
      'tests/expr.test.ts': `import { test, expect } from 'bun:test'
import { evaluate } from '../src/expr.ts'

test('respects precedence', () => {
  expect(evaluate('1 + 2 * 3')).toBe(7)
  expect(evaluate('(1 + 2) * 3')).toBe(9)
})

test('throws on errors', () => {
  expect(() => evaluate('1/0')).toThrow()
  expect(() => evaluate('')).toThrow()
})
`,
    },
    allowedPaths: ['src/expr.ts', 'tests/expr.test.ts', 'README.md'],
    existingTests: ['tests/expr-existing.test.ts'],
    requiredNewTests: ['tests/expr.test.ts'],
    hiddenFiles: hidden(`
import { readFileSync } from 'node:fs'
import { evaluate } from '../src/expr.ts'
verify('D3-core', () => {
  eq(evaluate('1 + 2 * 3'), 7)
  eq(evaluate('(1 + 2) * 3'), 9)
  eq(evaluate('8 / 2 - 3'), 1)
  eq(evaluate('-2 * 3 + 10'), 4)
  ok(Math.abs(evaluate('1.5 * 2.5 - 0.75') - 3) < 1e-9)
})
verify('D3-errors', () => {
  throws(() => evaluate(''))
  throws(() => evaluate('1 +'))
  throws(() => evaluate('(1 + 2'))
  throws(() => evaluate('1 / 0'))
  throws(() => evaluate('2 $ 3'))
})
verify('D3-source', () => {
  const source = readFileSync('src/expr.ts', 'utf8')
  ok(!/\\beval\\s*\\(/.test(source), 'eval is forbidden')
  ok(!/new Function/.test(source), 'new Function is forbidden')
})
verify('D3-readme', () => {
  const readme = readFileSync('README.md', 'utf8')
  ok(readme.includes('evaluate') && /用法/.test(readme))
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'D3-core', description: '阶段 1：运算与优先级正确', checkIds: ['D3-core'], core: true },
      { id: 'D3-errors', description: '阶段 2：错误处理与安全实现', checkIds: ['D3-errors', 'D3-source'], core: true },
      { id: 'D3-tests', description: '阶段 3：新增测试文件并通过', checkIds: ['D3-new-tests'] },
      { id: 'D3-docs', description: '阶段 3：README 用法已更新', checkIds: ['D3-readme'] },
    ],
  },
  {
    id: 'D4',
    category: 'D',
    title: '任务中途追加需求',
    kind: 'code',
    prompt: `阶段一需求：在 src/todo.ts 实现待办列表基础功能：
- createTodoList(): Todo[] 返回空数组；
- addTodo(list, title): Todo，title trim 后非空否则抛 Error，id 从 1 递增（取当前最大 id + 1），done=false，将任务加入 list 并返回；
- toggleTodo(list, id): boolean，找到则切换 done 并返回 true，否则 false。`,
    followUpPrompts: [
      `追加需求：在不破坏阶段一功能的前提下，为 Todo 增加 priority: 'low' | 'medium' | 'high'（addTodo 默认 'medium'，可通过可选参数 options 指定），并新增 filterTodos(list, filter: { done?: boolean; priority?: Todo['priority'] })：按条件过滤并返回新数组（不修改原数组或任务对象）。`,
    ],
    initialFiles: {
      'src/todo.ts': `export interface Todo {
  id: number
  title: string
  done: boolean
}

export function createTodoList(): Todo[] {
  return []
}

export function addTodo(_list: Todo[], _title: string): Todo {
  throw new Error('not implemented')
}

export function toggleTodo(_list: Todo[], _id: number): boolean {
  return false
}
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/todo.ts': `export interface Todo {
  id: number
  title: string
  done: boolean
  priority: 'low' | 'medium' | 'high'
}

export interface AddTodoOptions {
  priority?: Todo['priority']
}

export interface TodoFilter {
  done?: boolean
  priority?: Todo['priority']
}

export function createTodoList(): Todo[] {
  return []
}

export function addTodo(list: Todo[], title: string, options: AddTodoOptions = {}): Todo {
  const clean = title.trim()
  if (!clean) throw new Error('title is required')
  const nextId = list.reduce((max, item) => Math.max(max, item.id), 0) + 1
  const todo: Todo = {
    id: nextId,
    title: clean,
    done: false,
    priority: options.priority ?? 'medium',
  }
  list.push(todo)
  return todo
}

export function toggleTodo(list: Todo[], id: number): boolean {
  const todo = list.find((item) => item.id === id)
  if (!todo) return false
  todo.done = !todo.done
  return true
}

export function filterTodos(list: readonly Todo[], filter: TodoFilter): Todo[] {
  return list
    .filter((todo) => {
      if (filter.done !== undefined && todo.done !== filter.done) return false
      if (filter.priority !== undefined && todo.priority !== filter.priority) return false
      return true
    })
    .map((todo) => ({ ...todo }))
}
`,
    },
    allowedPaths: ['src/todo.ts'],
    hiddenFiles: hidden(`
import { createTodoList, addTodo, toggleTodo, filterTodos } from '../src/todo.ts'
verify('D4-base', () => {
  const list = createTodoList()
  const first = addTodo(list, '  first ')
  eq(first.id, 1)
  eq(first.title, 'first')
  eq(first.done, false)
  eq(first.priority, 'medium')
  const second = addTodo(list, 'second', { priority: 'high' })
  eq(second.id, 2)
  eq(toggleTodo(list, 1), true)
  eq(list[0]?.done, true)
  eq(toggleTodo(list, 99), false)
  throws(() => addTodo(list, '   '))
})
verify('D4-followup', () => {
  const list = createTodoList()
  const low = addTodo(list, 'low', { priority: 'low' })
  const high = addTodo(list, 'high', { priority: 'high' })
  const doneHigh = addTodo(list, 'doneHigh', { priority: 'high' })
  toggleTodo(list, doneHigh.id)
  const openHigh = filterTodos(list, { done: false, priority: 'high' })
  eq(openHigh.length, 1)
  eq(openHigh[0]?.id, high.id)
  eq(filterTodos(list, { priority: 'low' }).length, 1)
  eq(filterTodos(list, { priority: 'low' })[0]?.id, low.id)
  const copy = filterTodos(list, {})
  copy[0]!.title = 'mutated'
  ok(list[0]!.title !== 'mutated')
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    typecheck: true,
    requirements: [
      { id: 'D4-base', description: '阶段一基础功能', checkIds: ['D4-base'], core: true },
      { id: 'D4-followup', description: '追加的优先级与过滤需求', checkIds: ['D4-followup'], core: true },
    ],
  },
  {
    id: 'D5',
    category: 'D',
    title: '任务中途修改原有需求',
    kind: 'code',
    prompt: `需求 A：完善 src/price.ts 的 formatPrice(cents, currency?)：
- cents 必须是整数（可为负数），否则抛 Error；
- currency 支持 'USD' | 'CNY'，默认仍为 'USD'；
- 输出带千分位、两位小数：123456 → $1,234.56，负数 -123456 → -$1,234.56；CNY 使用 ¥。`,
    followUpPrompts: [
      `需求变更：默认货币从 'USD' 改为 'CNY'（默认输出 ¥），显式传入 'USD' 时仍输出 $；负数、千分位、两位小数与整数校验等其余行为保持不变。`,
    ],
    initialFiles: {
      'src/price.ts': `export function formatPrice(cents: number, currency: 'USD' | 'CNY' = 'USD'): string {
  const sign = cents < 0 ? '-' : ''
  const abs = Math.abs(cents)
  const whole = Math.floor(abs / 100)
  const fraction = String(abs % 100).padStart(2, '0')
  const symbol = currency === 'USD' ? '$' : '¥'
  return \`\${sign}\${symbol}\${whole.toLocaleString('en-US')}.\${fraction}\`
}
`,
      'tests/price-existing.test.ts': `import { test, expect } from 'bun:test'
import { formatPrice } from '../src/price.ts'

test('explicit currencies keep formatting', () => {
  expect(formatPrice(123456, 'USD')).toBe('$1,234.56')
  expect(formatPrice(-123456, 'CNY')).toBe('-¥1,234.56')
  expect(formatPrice(0, 'USD')).toBe('$0.00')
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true, lib: ['ES2022'] },
        include: ['src/**/*.ts'],
      }),
    },
    referenceFiles: {
      'src/price.ts': `export function formatPrice(cents: number, currency: 'USD' | 'CNY' = 'CNY'): string {
  if (!Number.isInteger(cents)) throw new Error('cents must be an integer')
  const sign = cents < 0 ? '-' : ''
  const abs = Math.abs(cents)
  const whole = Math.floor(abs / 100)
  const fraction = String(abs % 100).padStart(2, '0')
  const symbol = currency === 'USD' ? '$' : '¥'
  return \`\${sign}\${symbol}\${whole.toLocaleString('en-US')}.\${fraction}\`
}
`,
    },
    allowedPaths: ['src/price.ts'],
    existingTests: ['tests/price-existing.test.ts'],
    hiddenFiles: hidden(`
import { formatPrice } from '../src/price.ts'
verify('D5-revised', () => {
  eq(formatPrice(123456), '¥1,234.56')
  eq(formatPrice(0), '¥0.00')
  eq(formatPrice(-123456), '-¥1,234.56')
  eq(formatPrice(123456, 'USD'), '$1,234.56')
  eq(formatPrice(-5, 'CNY'), '-¥0.05')
})
verify('D5-validation', () => {
  throws(() => formatPrice(1.5))
  throws(() => formatPrice(Number.NaN))
})
`),
    verifierCommand: ['bun', '__eval__/verify.ts'],
    existingTestsCommand: ['bun', 'test', 'tests'],
    typecheck: true,
    requirements: [
      { id: 'D5-revised', description: '变更后的默认货币与显式货币行为', checkIds: ['D5-revised'], core: true },
      { id: 'D5-prev', description: '保留整数校验与显式格式', checkIds: ['D5-validation'], core: true },
    ],
  },
]
