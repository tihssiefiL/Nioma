import type { ExpertProfile, ProjectStack } from '@nioma/protocol'
import { MAX_EXPERTS_PER_ANALYSIS } from '@nioma/protocol'

/**
 * 需求关键词与专家能力标签的对应关系。
 *
 * 这是一张**建议表**而不是权限表：命中的只是「这个人大概相关」，用户随时可以
 * 改成别的阵容。因此宁可少而准（每条规则几个明确词），也不做模糊的同义词扩展
 * ——推荐错了比不推荐更烦。
 */
interface TopicRule {
  /** 需求里出现这些词，就有该主题的倾向。 */
  keywords: string[]
  /** 与之对应的专家能力标签（小写）。 */
  capabilities: string[]
}

const TOPIC_RULES: TopicRule[] = [
  {
    keywords: [
      '界面',
      '页面',
      '面板',
      '弹窗',
      '对话框',
      '样式',
      '前端',
      '组件',
      '交互',
      '按钮',
      '表单',
      '布局',
      '动画',
      'ui',
      'css',
      'react',
      'vue',
      'electron',
    ],
    capabilities: ['frontend', 'ui', 'accessibility', 'state-management'],
  },
  {
    keywords: ['接口', '服务端', '后端', 'api', '鉴权', '认证', '权限', '事务', '并发', '超时', '幂等', '重试'],
    capabilities: ['backend', 'api', 'auth', 'reliability'],
  },
  {
    keywords: ['数据库', '表结构', '迁移', '索引', 'sql', '存储', '持久化', '数据一致性', 'schema'],
    capabilities: ['database', 'migration', 'consistency', 'sql'],
  },
  {
    keywords: ['测试', '验收', '回归', '用例', '覆盖率', '质量', '冒烟'],
    capabilities: ['testing', 'regression', 'acceptance'],
  },
  {
    keywords: ['架构', '重构', '拆分', '依赖', '取舍', '性能', '可维护性', '方案对比'],
    capabilities: ['architecture', 'trade-off', 'api-design'],
  },
  {
    keywords: ['需求', '范围', '目标', '优先级', '用户', '场景', '澄清', '验收标准', '不做'],
    capabilities: ['product', 'requirements', 'scope', 'acceptance'],
  },
  // 服务器类主题分开四条：「换发行版就得换命令」「部署与回滚」「中间件安装配置」
  // 「容器还是集群」是四种不同的判断，合并成一条会让一个词同时拉进三位专家。
  {
    keywords: [
      'linux',
      'ubuntu',
      'debian',
      'centos',
      'rhel',
      'rocky',
      'almalinux',
      'fedora',
      'alpine',
      'apt',
      'dnf',
      'yum',
      'apk',
      'systemd',
      '内核',
      '发行版',
      '防火墙',
      'selinux',
      '开机自启',
    ],
    capabilities: ['linux', 'distro', 'package-manager', 'systemd'],
  },
  {
    keywords: [
      '部署',
      '上线',
      '运维',
      '服务器',
      '脚本',
      '定时任务',
      'cron',
      '备份',
      '数据恢复',
      '日志',
      '监控',
      '告警',
      '回滚',
      '证书',
      '负载均衡',
    ],
    capabilities: ['ops', 'deployment', 'scripting', 'backup', 'monitoring'],
  },
  {
    keywords: [
      '中间件',
      'nginx',
      'redis',
      'mysql',
      'postgres',
      'postgresql',
      'mongodb',
      'rabbitmq',
      'kafka',
      'elasticsearch',
      'tomcat',
      '反向代理',
      '代理服务器',
      '端口冲突',
      'tls',
      'https',
    ],
    capabilities: ['middleware', 'service-config', 'reverse-proxy', 'tls'],
  },
  {
    keywords: ['容器', 'docker', 'podman', 'compose', '镜像', 'k8s', 'kubernetes', '集群', 'helm', 'ingress', 'pod', '编排'],
    capabilities: ['container', 'docker', 'compose', 'kubernetes', 'cluster'],
  },
]

/** 没有任何主题命中时的兜底：先把需求和取舍讲清楚。 */
const FALLBACK_CAPABILITIES = ['product', 'requirements', 'architecture']

/**
 * 项目栈标签 → 能力标签。
 *
 * 画像里的 `frameworks` 本身就用能力词（frontend/backend/database…），可以直接
 * 比对；这里补的是语言与工具。**不**把 typescript/javascript 映射成 frontend：
 * TS 同样常用来写服务端，靠语言猜方向正是这次要修掉的误判，方向交给框架依赖说。
 */
const STACK_CAPABILITY_TAGS: Record<string, string[]> = {
  java: ['backend'],
  python: ['backend'],
  go: ['backend'],
  rust: ['backend'],
  php: ['backend'],
  ruby: ['backend'],
  docker: ['container', 'ops'],
  'docker-compose': ['compose', 'container'],
  maven: ['backend'],
  gradle: ['backend'],
  make: ['scripting'],
}

/** 画像里的一条事实：能力标签 + 给用户看的依据。 */
interface StackSignal {
  tag: string
  label: string
}

/** 把画像摊平成「标签 + 依据」；同一标签只留第一条依据，避免理由刷屏。 */
function stackSignals(stack: ProjectStack | undefined): StackSignal[] {
  if (!stack) return []
  const seen = new Map<string, string>()
  const add = (tag: string, label: string): void => {
    if (!seen.has(tag)) seen.set(tag, label)
  }
  for (const item of stack.frameworks) add(item.toLowerCase(), `项目依赖 ${item}`)
  for (const item of stack.languages) {
    for (const tag of STACK_CAPABILITY_TAGS[item.toLowerCase()] ?? []) add(tag, `项目语言 ${item}`)
  }
  for (const item of stack.tools) {
    for (const tag of STACK_CAPABILITY_TAGS[item.toLowerCase()] ?? []) add(tag, `项目使用 ${item}`)
  }
  return [...seen].map(([tag, label]) => ({ tag, label }))
}

/** 命中需求主题的程度；0 表示不相关。 */
export function scoreExpert(requirement: string, expert: ExpertProfile): number {
  const text = requirement.toLowerCase()
  if (!text.trim()) return 0
  const caps = expert.capabilities.map((item) => item.toLowerCase())
  let score = 0
  for (const rule of TOPIC_RULES) {
    if (!rule.keywords.some((keyword) => text.includes(keyword.toLowerCase()))) continue
    if (caps.some((cap) => rule.capabilities.includes(cap))) score += 2
  }
  return score
}

/** 一位专家的推荐结果：分数 + 为什么推荐（给用户看的依据）。 */
export interface ExpertRecommendation {
  id: string
  score: number
  reasons: string[]
}

/**
 * 打分并给出理由。
 *
 * 需求命中 +2、项目栈命中 +1：用户明确说要做的事比「项目里恰好有什么」更能
 * 决定该请谁；但栈信号能把「需求里带个页面词就把前端专家顶到第一」压下去。
 * 两路都没命中时给 0 分，由调用方决定兜底。
 */
export function explainExpert(
  requirement: string,
  expert: ExpertProfile,
  stack?: ProjectStack,
): ExpertRecommendation {
  const text = requirement.toLowerCase()
  const caps = expert.capabilities.map((item) => item.toLowerCase())
  const reasons: string[] = []
  let score = 0

  if (text.trim()) {
    for (const rule of TOPIC_RULES) {
      const hit = rule.keywords.find((keyword) => text.includes(keyword.toLowerCase()))
      if (!hit) continue
      if (!caps.some((cap) => rule.capabilities.includes(cap))) continue
      score += 2
      reasons.push(`需求提到「${hit}」`)
    }
  }

  for (const signal of stackSignals(stack)) {
    if (!caps.includes(signal.tag)) continue
    score += 1
    reasons.push(signal.label)
  }

  return { id: expert.id, score, reasons }
}

/**
 * 按需求与项目栈推荐参与评估的专家（带理由）。
 *
 * 只返回建议，不改变任何配置：预选是默认值，用户仍可自由增删。
 * 需求为空时不推荐——还没说要做什么，就先塞几个人进来只会让人以为必须选。
 */
export function recommendExperts(
  requirement: string,
  experts: ExpertProfile[],
  stack?: ProjectStack,
  limit: number = MAX_EXPERTS_PER_ANALYSIS,
): ExpertRecommendation[] {
  if (!requirement.trim() || experts.length === 0 || limit <= 0) return []

  const scored = experts
    .map((expert, index) => ({ index, ...explainExpert(requirement, expert, stack) }))
    .filter((item) => item.score > 0)
    // 同分时保持传入顺序（内置模板在前），让结果稳定可预期。
    .sort((a, b) => b.score - a.score || a.index - b.index)

  if (scored.length > 0) return scored.slice(0, limit).map(({ id, score, reasons }) => ({ id, score, reasons }))

  // 没命中就退到「先澄清需求、再看取舍」：这比随机选一个技术专家更贴近问题。
  return experts
    .filter((expert) => expert.capabilities.some((cap) => FALLBACK_CAPABILITIES.includes(cap.toLowerCase())))
    .slice(0, Math.min(2, limit))
    .map((expert) => ({ id: expert.id, score: 0, reasons: ['先把需求与取舍讲清楚'] }))
}

/**
 * 按需求推荐参与评估的专家（只要 id）。
 *
 * 保留这个入口给不关心依据的调用方；需要展示「为什么推荐」时用 `recommendExperts`。
 */
export function recommendExpertIds(
  requirement: string,
  experts: ExpertProfile[],
  limit: number = MAX_EXPERTS_PER_ANALYSIS,
  stack?: ProjectStack,
): string[] {
  return recommendExperts(requirement, experts, stack, limit).map((item) => item.id)
}
