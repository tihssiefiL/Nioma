import type { ExpertProfile } from '@nioma/protocol'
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

/**
 * 按需求推荐参与评估的专家。
 *
 * 只返回 id，不改变任何配置：预选是默认值，用户仍可自由增删。
 * 需求为空时不推荐——还没说要做什么，就先塞几个人进来只会让人以为必须选。
 */
export function recommendExpertIds(
  requirement: string,
  experts: ExpertProfile[],
  limit: number = MAX_EXPERTS_PER_ANALYSIS,
): string[] {
  if (!requirement.trim() || experts.length === 0 || limit <= 0) return []

  const scored = experts
    .map((expert, index) => ({ expert, index, score: scoreExpert(requirement, expert) }))
    .filter((item) => item.score > 0)
    // 同分时保持传入顺序（内置模板在前），让结果稳定可预期。
    .sort((a, b) => b.score - a.score || a.index - b.index)

  if (scored.length > 0) {
    const picked: string[] = []
    for (const item of scored) {
      if (picked.length >= limit) break
      picked.push(item.expert.id)
    }
    return picked
  }

  // 没命中就退到「先澄清需求、再看取舍」：这比随机选一个技术专家更贴近问题。
  const fallback = experts.filter((expert) =>
    expert.capabilities.some((cap) => FALLBACK_CAPABILITIES.includes(cap.toLowerCase())),
  )
  return fallback.slice(0, Math.min(2, limit)).map((expert) => expert.id)
}
