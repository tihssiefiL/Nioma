/**
 * Stable error-code dictionary. Every actionable failure carries a stable
 * code prefix plus a Chinese message: `CODE: 中文说明（细节）`.
 * Codes are part of the protocol contract — do not rename them casually.
 */
export const ERROR_CODES = {
  PI_SDK_CLEANUP_FAILED: 'Pi SDK 清理失败',
  PI_SDK_UPDATE_FAILED: 'Pi SDK 更新失败',
  // workspace & granted tools
  PATH_OUTSIDE_GRANT: '路径超出授权目录，拒绝访问',
  GRANT_READ_ONLY: '授权目录为只读，拒绝写入',
  SANDBOX_WRITE_DENIED: '写入超出授权目录，需要授权后才能执行',
  /** 安全沙箱无法初始化（profile/任务临时目录/wrapper 构建失败）：拒绝执行而不是降级裸跑。 */
  SANDBOX_INIT_FAILED: '安全沙箱初始化失败，已拒绝执行',
  BLOCKED_COMMAND: '危险命令已被拦截',
  APPROVAL_REQUIRED: '该命令需要用户确认后才能执行',
  USER_DENIED: '用户拒绝执行该命令',
  APPROVAL_TIMEOUT: '等待用户确认超时，命令未执行',
  /** 单次工具调用的执行预算用完，调用已被中止。 */
  TOOL_LOOP: '检测到重复探查，已停止本轮执行',
  TOOL_TIMEOUT: '工具调用超时，已中止',
  USER_NO_ANSWER: '用户未回答问题',
  INTERACTION_INVALID: '确认请求不存在或应答无效',
  NIOMA_PATH_GUARD: '命令试图离开授权目录，已被守卫终止',
  // edit tool（精确文本替换失败：模型需要基于当前文件正文重新定位，而不是反复重试或覆盖整文件）
  /** oldText 在文件中找不到（文件已被修改 / 空白与换行不一致）。 */
  EDIT_TARGET_NOT_FOUND: '未找到要替换的原文，请重新读取文件后重试',
  /** oldText 在文件中出现多次，需要更多上下文使其唯一。 */
  EDIT_TARGET_AMBIGUOUS: '要替换的原文出现多次，请提供更多上下文使其唯一',
  /** 替换结果与原文相同，不需要真正修改文件。 */
  EDIT_NO_CHANGE: '替换内容与原内容相同，无需修改',
  /** 同一调用的多个 edits 目标区域相互重叠。 */
  EDIT_OVERLAPPING_CHANGES: '多个编辑目标相互重叠，请合并后重试',
  /** edit 参数形状不合法（缺少 edits / oldText 为空）。 */
  EDIT_INVALID_ARGUMENT: '编辑参数无效',
  /** 文件存在但不能读写（EACCES / EPERM）。 */
  EDIT_PERMISSION_DENIED: '没有编辑该文件的权限',
  /**
   * 并发写入冲突：文件在读取/上次操作后被其他会话或外部修改，
   * 本次写入被拒绝（不会静默覆盖）。模型需重新读取最新内容后重新生成修改。
   */
  FILE_WRITE_CONFLICT: '文件已被其他会话或外部修改，已拒绝覆盖；请重新读取最新内容后再修改',
  /** 写入目标经过软链接后无法安全解析（悬空/循环/指向未授权目录或目标切换）。 */
  FILE_WRITE_TARGET_UNSAFE: '写入目标无法安全解析（悬空或循环软链接/目标变化），已拒绝写入',
  // session references（会话路径引用）
  REFERENCE_NOT_FOUND: '引用的路径不存在',
  REFERENCE_INVALID_TYPE: '只能引用普通文件或文件夹',
  REFERENCE_ROOT_FORBIDDEN: '不能引用文件系统根目录或用户主目录本身',
  REFERENCE_LIMIT: '每个会话最多引用 20 个路径',
  REFERENCE_NO_LOCAL_PATH: '无法获取拖入内容的本地路径',
  // reveal in OS file manager（在系统文件管理器中打开）
  REVEAL_TARGET_MISSING: '目标已不存在，可能已被删除或移动',
  REVEAL_FAILED: '系统文件管理器没能打开该路径',
  // runtime & host RPC
  RUN_FAILED: '本轮运行失败',
  /** 模型检测到重复生成后主动中断（Provider finish_reason: repetition）。 */
  PROVIDER_REPETITION: '模型检测到重复生成，本次运行已中断',
  /** 模型输出达到长度上限被截断（Provider finish_reason: length）。 */
  PROVIDER_OUTPUT_LIMIT: '模型输出达到长度上限，本次运行已中断',
  /** 与模型服务的网络连接异常中断。 */
  PROVIDER_NETWORK_ERROR: '模型服务网络异常，本次运行已中断',
  /** Provider 返回未识别或内容策略等终止原因。 */
  PROVIDER_INTERRUPTED: '模型生成意外中断',
  /** 工具参数解析或校验失败，该调用没有执行。 */
  INVALID_TOOL_ARGUMENTS: '工具调用参数不完整或格式无效，该调用未执行',
  /** “继续任务”时找不到可继续的中断轮次。 */
  RUN_RECOVERY_UNAVAILABLE: '当前没有可继续的中断任务',
  /** 会话有运行或结算在进行，暂时不能继续任务。 */
  RUN_RECOVERY_BLOCKED: '当前会话状态不允许继续任务，请稍后重试',
  RUN_IN_PROGRESS: '已有会话正在运行，请等待完成或先停止',
  /** 同时运行的会话数已达上限（一个父会话 + 若干子会话）。 */
  RUN_LIMIT_REACHED: '同时运行的会话数已达上限',
  HOST_REQUEST_FAILED: '宿主能力调用失败',
  // context meter & compaction
  CONTEXT_UNAVAILABLE: '读取上下文用量失败',
  COMPACT_FAILED: '上下文压缩失败',
  /** 摘要模型返回空/仅脚手架内容；已拒绝提交压缩记录，原始历史保持不变。 */
  COMPACT_SUMMARY_INVALID: '上下文摘要无效，已保留原始历史，请重试压缩',
  COMPACT_CIRCUIT_OPEN: '连续多次摘要无效，已暂停自动压缩；请手动重试压缩或切换模型后恢复',
  /** Pi refuses to compact a transcript that is still shorter than its keep window. */
  COMPACT_NOTHING: '对话还太短，没有可压缩的历史',
  /** Pi refuses a second compaction when the newest transcript entry is already a summary. */
  COMPACT_ALREADY: '刚刚已经压缩过，继续对话后再压缩才有新的历史',
  COMPACT_IN_PROGRESS: '正在压缩上下文，请稍候',
  // session forking
  FORK_SESSION_RUNNING: '当前会话正在运行，结束后再分叉',
  /** 指定轮次不存在，或它没有留下可定位的对话记录。 */
  FORK_TARGET_MISSING: '找不到要分叉的轮次，可能已被清理',
  /** 会话还没有任何可复制的对话（或 Pi transcript 已丢失）。 */
  FORK_NO_TRANSCRIPT: '这段对话还没有可复制的记录',
  /** 分叉拷贝失败；已经写入的目录会被清理。 */
  FORK_COPY_FAILED: '分叉失败，已回滚',
  // web search (hidden window)
  SEARCH_EMPTY_QUERY: '搜索词不能为空',
  SEARCH_TIMEOUT: '搜索页加载超时',
  SEARCH_FAILED: '搜索页加载失败',
  SEARCH_EMPTY: '搜索页未返回结果（可能触发验证码或页面结构变化）',
  // web fetch
  FETCH_INVALID_URL: '无效的 URL',
  FETCH_SCHEME: '只支持 http/https',
  FETCH_PRIVATE_ADDRESS: '拒绝访问本机或内网/保留地址',
  FETCH_DNS: '域名无法解析或解析到内网/保留地址',
  FETCH_TOO_LARGE: '响应超过大小上限',
  FETCH_REDIRECT: '重定向异常',
  FETCH_HTTP: 'HTTP 请求失败',
  FETCH_CONTENT_TYPE: '不支持的内容类型',
  // page（Agent 浏览器 / 页面验证）
  /** URL 不是 http/https，或形态无法解析。 */
  PAGE_INVALID_URL: '页面地址无效，只支持 http/https',
  /** 页面在超时时间内没有响应（加载、观察或截图）。 */
  PAGE_TIMEOUT: '页面未在超时时间内响应，可重试或重新打开',
  PAGE_LOAD_FAILED: '页面加载失败',
  /** 没有打开的页面，或页面已被关闭／随会话销毁。 */
  PAGE_NOT_OPEN: '当前会话还没有打开的页面，请先调用 page_open',
  /** 引用的代际已过期（导航、重渲染或再次观察过）。 */
  PAGE_REF_STALE: '元素引用已失效，请先重新调用 page_observe',
  /** 目标元素存在但当前不可点击（被遮挡、尺寸为 0、不可见）。 */
  PAGE_TARGET_UNCLICKABLE: '目标元素当前不可点击，请重新观察页面',
  /** ref 指向的元素不接受输入。 */
  PAGE_TARGET_NOT_EDITABLE: '目标元素不是可编辑字段，请重新观察后选择输入框或编辑区',
  /** 定位不到元素（selector 不命中或 ref 不存在）。 */
  PAGE_TARGET_MISSING: '页面上找不到目标元素',
  /** 截图数据为空或尺寸无效（页面未完成布局）。 */
  PAGE_SCREENSHOT_EMPTY: '截图内容无效：页面尚未完成布局，可稍后重试或改用 page_extract',
  /** 截图或正文超过上限，需要模型收窄目标。 */
  PAGE_OUTPUT_TOO_LARGE: '结果超过体积上限，请缩小范围（更小的 selector 或改用 text 模式）',
  /** 同一会话的页面操作排队超时。 */
  PAGE_BUSY: '页面正忙，当前操作排队超时，请稍后重试',
  /** 本地页面不存在或不可读。 */
  PAGE_FILE_MISSING: '本地页面不存在或不可读',
  /** 本地预览只接受 HTML 文件或含 index.html 的目录。 */
  PAGE_FILE_UNSUPPORTED: '本地预览只支持 HTML 文件或包含 index.html 的目录',
  // delegated child sessions
  DELEGATION_DEPTH: '子会话不能再派发子会话',
  DELEGATION_LIMIT: '运行中的子会话已达上限',
  /** 子会话还没跑完就到了截止时间；已中止并汇总已知结果。 */
  DELEGATION_TIMEOUT: '子会话执行超时',
  /** 当前环境不支持派发（纯对话模式 / 未绑定项目 / 渠道不可用）。 */
  DELEGATION_UNAVAILABLE: '当前会话不能派发子会话',
  /** 任务依赖图非法（重复 taskId / 不存在依赖 / 循环依赖）。 */
  DELEGATION_PLAN_INVALID: '委派任务计划非法（依赖或任务标识不合法）',
  /** 完全一致的等价子任务正在运行/排队或已完成且文件未变化。 */
  DELEGATION_DUPLICATE: '检测到完全一致的重复子任务，已跳过重复执行',
  // in-session rewind
  REWIND_SESSION_RUNNING: '当前会话正在运行，结束后再回退',
  /** 要回退的轮次不在当前分支上（可能已被回退或被删）。 */
  REWIND_TARGET_MISSING: '找不到要回退的轮次',
  // session log format
  /** 日志由更新版的 Nioma 写入；降级打开时必须拒绝，不能当成空会话。 */
  SESSION_FORMAT_UNSUPPORTED: '会话记录版本过新，请升级 Nioma 后再打开',
  // encrypted Pi transcript (round20, isolated experiment)
  /** 加密 Pi 会话记录写入失败；本轮不报告成功，避免已确认数据丢失。 */
  PI_TRANSCRIPT_WRITE_FAILED: '加密会话记录写入失败，已停止操作以避免数据丢失',
  /** 加密 Pi 会话记录读取/解密失败。 */
  PI_TRANSCRIPT_READ_FAILED: '加密会话记录读取失败',
  /** 加密 Pi 会话记录的密钥不可用或不匹配。 */
  PI_TRANSCRIPT_KEY_UNAVAILABLE: '加密会话记录的密钥不可用，无法读写会话记录',
  /** 加密 Pi 会话记录完整性校验失败（密文损坏/校验链不匹配）。 */
  PI_TRANSCRIPT_CORRUPT: '加密会话记录已损坏或校验失败，已拒绝继续',
  /** 存在性标记表明会话有记录，但加密记录文件缺失。 */
  PI_TRANSCRIPT_MISSING: '加密会话记录缺失，拒绝按空会话继续',
  /** 已提交记录被截断；拒绝按不完整历史继续。 */
  PI_TRANSCRIPT_TRUNCATED: '加密会话记录被截断，拒绝按不完整历史继续',
  /** 同一会话的加密记录正被其他写入者占用。 */
  PI_TRANSCRIPT_LOCKED: '加密会话记录正被其他写入者占用，请稍后重试',
  /** 加密存储启动门禁处于阻塞状态，拒绝以明文读写会话记录。 */
  PI_TRANSCRIPT_MODE_BLOCKED: '加密存储处于阻塞状态，拒绝以明文读写会话记录',
  /** 加密 Pi 会话记录格式版本不支持。 */
  PI_TRANSCRIPT_FORMAT_UNSUPPORTED: '加密会话记录格式版本不支持',
  // persistent shell
  /** 持久 shell 启动失败（沙箱不可用、spawn 失败等）。 */
  SHELL_UNAVAILABLE: '持久 shell 启动失败',
  // background jobs
  /** 一个会话同时运行的后台作业已达上限。 */
  JOB_LIMIT_REACHED: '同时运行的后台作业已达上限',
  /** 作业 id 不存在，或作业已随应用退出而消失。 */
  JOB_NOT_FOUND: '找不到这个后台作业，可能已随应用退出',
  // plan approval
  /** 会话要求先出方案：写入类工具在方案获批前不可用。 */
  PLAN_REQUIRED: '本会话要求先提交执行方案并获得批准，才能改文件',
  // skill library & import（技能库与导入）
  /** frontmatter 缺失或缺 name/description，文件不是合法技能。 */
  SKILL_IMPORT_PARSE: '技能文件解析失败：需要 frontmatter 且含 name 与 description',
  /** name 是目录键与工具查找键，必须文件系统安全。 */
  SKILL_NAME_INVALID: '技能名称不合法：仅限字母数字与 -_，以字母数字开头，长度 1-64',
  SKILL_NAME_CONFLICT: '技能库已存在同名技能，请改名或确认覆盖',
  SKILL_BUILTIN_RESERVED: '内置技能只读：不可覆盖、占用同名或删除',
  SKILL_TOO_LARGE: '技能文件超过大小上限（1 MB）',
  SKILL_NOT_FOUND: '技能不存在或已被删除',
  SKILL_IMPORT_READ: '技能文件读取失败',
  /** zip 结构不合法：解压失败、根目录缺 SKILL.md 或多于一个。 */
  SKILL_ZIP_INVALID: 'zip 解析失败：根目录必须恰含一个 SKILL.md',
  /** 条目数 / 解压总量 / 单文件任一超限（防 zip 炸弹）。 */
  SKILL_ZIP_TOO_LARGE: 'zip 超过上限：条目 ≤ 200、解压总量 ≤ 10 MB、单文件 ≤ 1 MB',
  /** 绝对路径、.. 穿越或反斜杠等不安全条目路径（zip-slip）。 */
  SKILL_ZIP_UNSAFE: 'zip 含不安全路径：禁止绝对路径与 .. 穿越',
  SKILL_RESOURCE_NOT_FOUND: '技能资源不存在',
  SKILL_RESOURCE_TOO_LARGE: '技能资源超过大小上限（1 MB）',
  /** 路径越出技能目录，或内容不是文本。 */
  SKILL_RESOURCE_INVALID: '技能资源路径不合法或不是文本文件',
  // plugin system（插件系统）
  /** 清单缺字段、字段类型或格式不合法。 */
  PLUGIN_MANIFEST_INVALID: '插件清单无效',
  /** schemaVersion 不是当前宿主支持的版本。 */
  PLUGIN_SCHEMA_UNSUPPORTED: '插件协议版本不受支持',
  PLUGIN_IMPORT_READ: '插件文件读取失败',
  /** 容器损坏、不是有效 ZIP，或缺 plugin.json。 */
  PLUGIN_ZIP_INVALID: '插件包损坏或不含 plugin.json',
  PLUGIN_ZIP_TOO_LARGE: '插件包超过大小上限',
  /** 条目路径越界、符号链接或越出插件目录的引用。 */
  PLUGIN_ZIP_UNSAFE: '插件包包含不安全的路径',
  PLUGIN_PATH_INVALID: '插件内文件路径越出插件目录',
  /** 清单声明的技能目录、指令文件或 MCP 声明文件不存在。 */
  PLUGIN_FILE_MISSING: '插件声明的文件不存在',
  PLUGIN_NOT_FOUND: '插件不存在',
  /** 内置插件只读：不可卸载，也不允许第三方以同 id 覆盖。 */
  PLUGIN_BUILTIN_RESERVED: '内置插件只读：不可卸载、覆盖或占用同 id',
  /** 首版不支持代码插件能力（自定义工具、界面扩展）。 */
  PLUGIN_CAPABILITY_UNSUPPORTED: '当前版本不支持插件声明这类扩展能力',
  PLUGIN_INCOMPATIBLE: '插件与当前 Nioma 版本不兼容',
  PLUGIN_CONFIG_INVALID: '插件配置无效',
  // git panel（项目 Git 面板）
  /** 本机没有可执行的 git，或不在 PATH 里。 */
  GIT_NOT_INSTALLED: '未找到 git，请先安装 Git 并确保它在 PATH 中',
  /** 项目根不在 Git 仓库里；面板需要先初始化。 */
  GIT_NOT_REPO: '当前项目不是 Git 仓库，可以先初始化',
  /** git 返回非零退出码；具体输出附在消息里。 */
  GIT_COMMAND_FAILED: 'Git 命令执行失败',
  /** 暂存区没有可提交内容。 */
  GIT_NOTHING_TO_COMMIT: '没有可提交的改动，先暂存文件',
  /** 提交信息为空或只有空白。 */
  GIT_STALE_DIFF: '改动已变化，请刷新并重新审阅',
  GIT_HUNK_UNSUPPORTED: '该文件不支持逐段操作，请按文件处理',
  GIT_REVIEW_FAILED: '提交前审查失败',
  GIT_INVALID_SPLIT: '拆分方案无效，请检查分组和提交信息',
  GIT_SPLIT_STOPPED: '拆分提交已停止',
  GIT_WORKTREE_FAILED: '无法创建独立工作区',
  GIT_DIRTY_WORKSPACE: '请先提交或贮藏工作区改动，再重试',
  GIT_UNSAFE_CLEANUP: '工作区尚未合并、仍有文件、已锁定或有任务正在运行，不能清理',
  GIT_UNSUPPORTED_CONFLICT: '该冲突无法在线编辑，请在外部处理后手动暂存',
  GIT_EMPTY_MESSAGE: '提交信息不能为空',
  /** 存在未解决的冲突，需要先处理。 */
  GIT_CONFLICT: '仓库有未解决的冲突，先处理后再继续',
  /** 拉取 / 推送 / 获取时与远端通信失败（网络或凭据）。 */
  GIT_NETWORK: '与远端通信失败，检查网络或在终端完成一次登录',
  // worker mode（外部接管）
  WORKER_DISABLED: '外部接管未启用',
  WORKER_AUTH_FAILED: '接入凭据无效或已撤销',
  WORKER_PROJECT_NOT_ALLOWED: '项目未授权给外部接管',
  WORKER_TASK_NOT_FOUND: '外部任务不存在',
  WORKER_INVALID_INPUT: '外部任务参数不合法',
  WORKER_BUSY: '并发任务已达上限，请稍后重试或排队',
  WORKER_PERMISSION_DENIED: '当前客户端未被授予该能力',
  WORKER_FORBIDDEN: '操作被安全策略拒绝',
  WORKER_INTERACTION_INVALID: '交互已失效、类型不匹配或参数无效',
  WORKER_CONFLICT: '目标状态冲突，请刷新后重试',
  WORKER_TOOL_DISABLED: '受控工具未启用',
  // remote mode（移动远控）
  REMOTE_DISABLED: '远程连接未启用',
  REMOTE_AUTH_FAILED: 'Bridge 凭据无效或已撤销',
  REMOTE_DEVICE_UNKNOWN: '设备未配对或已撤销',
  REMOTE_DEVICE_MISMATCH: '请求中的设备身份与客户端证书不一致',
  REMOTE_SIGNATURE_INVALID: '设备签名校验失败',
  REMOTE_PERMISSION_DENIED: '当前请求不允许执行该操作',
  REMOTE_PROJECT_NOT_ALLOWED: '项目不存在或不可用',
  REMOTE_REQUEST_EXPIRED: '远程请求已过期',
  REMOTE_REQUEST_DUPLICATE: '同一请求标识的内容不一致',
  REMOTE_PAIRING_INVALID: '配对码无效或已过期',
  REMOTE_PAIRING_LOCKED: '配对尝试过多，请重新生成二维码',
  REMOTE_SESSION_UNAVAILABLE: '对话已删除或不可访问',
  REMOTE_INVALID_INPUT: '远程请求参数不合法',
  REMOTE_METHOD_UNKNOWN: '不支持的远程操作',
  REMOTE_VERSION_UNSUPPORTED: '协议版本不兼容，请升级',
  REMOTE_APPROVAL_STALE: '交互项已失效或已结束',
  REMOTE_APPROVAL_NOT_ALLOWED: '该交互项不允许此决议（桌面策略禁止或内容不合法）',
  REMOTE_BRIDGE_OFFLINE: '桌面 Bridge 离线或无法连接 Nioma',
  REMOTE_ATTACHMENT_INVALID: '附件信息无效或类型不支持',
  REMOTE_ATTACHMENT_TOO_LARGE: '附件超过大小上限',
  REMOTE_ATTACHMENT_LIMIT: '附件数量或待上传总量超过上限',
  REMOTE_ATTACHMENT_MISSING: '附件不存在、已过期或不属于当前设备',
  REMOTE_ATTACHMENT_CONFLICT: '附件分块序号或内容与已接收的不一致',
  REMOTE_CHANGE_NOT_FOUND: '找不到指定的轮次或改动',
  REMOTE_CHANGE_UNAVAILABLE: '该轮次没有可用的改动记录',
  /** 工具开关等状态类操作：宿主当前状态与 expected 不一致（已被另一端修改或正在变化）。 */
  REMOTE_STATE_CHANGED: '会话状态已变化，请刷新后重试',
  /** 停止请求的轮次已结束或不属于当前会话，不会影响新的轮次。 */
  REMOTE_RUN_STALE: '目标轮次已结束或不属于当前会话',
  /** 目录授权、系统软件安装 / 服务审批等只能在电脑端确认，远程无法回应。 */
  REMOTE_HOST_ONLY: '该操作需要在电脑端确认或处理',
  // built-in project terminal（项目内置终端）
  TERMINAL_UNAVAILABLE: '当前环境无法使用终端',
  TERMINAL_PROFILE_MISSING: '未找到所选 Shell',
  TERMINAL_CWD_INVALID: '终端启动目录不可用',
  TERMINAL_LIMIT_REACHED: '已达到终端标签上限',
  TERMINAL_START_FAILED: '终端启动失败',
  TERMINAL_CLOSED: '终端已结束或不可用',
  TERMINAL_INPUT_LIMIT: '输入过长或写入过快',
  TERMINAL_OUTPUT_LIMIT: '终端输出积压超过上限',
  TERMINAL_RUNTIME_EXITED: '终端服务意外退出',
  TERMINAL_CLEANUP_TIMEOUT: '未能确认终端进程已结束',
  // services panel（底部状态栏「正在运行的服务」）
  SERVICE_NOT_FOUND: '服务已结束或不再运行',
  SERVICE_NOT_OWNED: '只能停止由 Agent 会话或内置终端启动的服务',
  // general assistant / session scope（通用助手与会话范围）
  /** 会话范围与 mode / projectId 的组合矛盾，或请求了未知范围。 */
  SCOPE_INVALID: '会话范围无效',
  /** 会话正在运行（或有排队轮次 / 待审批），此时不能切换工具开关。 */
  SESSION_BUSY: '会话正忙，请等待当前轮次结束再切换',
  /** 操作只适用于通用会话，或当前通用会话因工具关闭而不具备该能力。 */
  CAPABILITY_UNAVAILABLE: '当前会话不支持该能力',
  /** 通用会话的工作目录创建或校验失败。 */
  GENERAL_WORKSPACE_FAILED: '无法准备工作目录',
  // temporary directory grants（会话级临时目录授权）
  /** 授权已撑销、已过期或不属于这个会话。 */
  GRANT_EXPIRED: '目录授权已撑销或过期，请重新授权',
  /** 授权请求被用户拒绝或等待超时。 */
  GRANT_DENIED: '未获得目录授权',
  /** 没有合法可用的授权请求（模型自行构造或参数越界）。 */
  GRANT_INVALID: '授权请求无效',
  // controlled install（受控安装）
  /** 当前平台或环境不支持这项安装操作（如非 macOS、找不到 brew）。 */
  INSTALL_UNAVAILABLE: '当前环境不支持这项安装操作',
  /** 安装 / 服务动作不在受控白名单内，或参数被判定为注入。 */
  INSTALL_TARGET_INVALID: '安装目标不在允许范围',
  /** 用户拒绝了安装或服务操作。 */
  INSTALL_DENIED: '用户拒绝了这个操作',
  /** 受控执行器返回非零退出码，或安装后验证失败。 */
  INSTALL_FAILED: '安装失败',
  /** 执行超过时限，已中止（不承诺回滚）。 */
  INSTALL_TIMEOUT: '安装超时，已中止',
  // dependency scan（CVE 多仓库排查）
  /** 排查参数无效（缺少仓库或公告信息）。 */
  SCAN_INVALID_INPUT: '排查参数无效',
  /** 某个仓库的依赖清单或锁文件读不到 / 格式不支持。 */
  SCAN_REPO_UNREADABLE: '仓库依赖清单不可读或格式不支持',
  // project protection（B1.1 项目保护优先于目录授权）
  /** 目标命中已登记项目（项目根 / 子目录），或操作的是包含项目的祖先目录。 */
  PROJECT_PROTECTED: '目标受已登记项目保护，Chat 对已登记项目最多只读',
  // 项目转交（ProjectHandoff）：结构化转交记录参数无效
  HANDOFF_INVALID: '项目转交内容无效',
  // 凭据保护（P0）：系统保护密钥 + 独立数据密钥，原数据不可覆盖
  /** 系统安全存储（钥匙串 / DPAPI / 密钥环）不可用或尚未解锁；Linux basic_text 视为不可用。 */
  CREDENTIAL_STORE_UNAVAILABLE: '系统凭据保护不可用，请解锁系统钥匙串后重试',
  /** 已有凭据密文，但包装密钥缺失、损坏或与密文/版本指针不匹配。 */
  CREDENTIAL_KEY_MISSING: '凭据密钥缺失或损坏，原数据已保留',
  /** 凭据数据文件、版本指针或旧版 secrets.json 校验失败。 */
  CREDENTIAL_DATA_CORRUPT: '凭据数据损坏或校验失败，原数据已保留',
  /** 旧版凭据迁移写入或重新打开校验失败；旧数据与旧密钥保留。 */
  CREDENTIAL_MIGRATION_FAILED: '旧版凭据迁移失败，原数据已保留',
  /** 旧版 master.key / secrets.json 清理未完成，副本仍在磁盘。 */
  CREDENTIAL_LEGACY_BACKUP: '旧版凭据副本仍在磁盘，请勿复制配置目录',
  /** 凭据原子写入失败；原文件保持不变。 */
  CREDENTIAL_STORE_WRITE_FAILED: '凭据写入失败，原数据已保留',
  // search index（P1 可重建搜索索引与用量索引）
  /** 索引被禁用 / 未就绪 / 密钥或驱动不可用；本次已回退直接扫描会话日志。 */
  INDEX_UNAVAILABLE: '搜索索引不可用，已回退直接扫描',
  /** 显式重建索引失败；原查询路径不受影响。 */
  INDEX_REBUILD_FAILED: '搜索索引重建失败（保留原查询）',
  /** 用量索引不可用或同步失败；本次已回退读取账本。 */
  USAGE_INDEX_UNAVAILABLE: '用量索引不可用，已回退读取账本',
  // task library & prompt templates（任务库与提示词模板）
  /** 条目不存在或已被清理。 */
  LIBRARY_ENTRY_NOT_FOUND: '任务或提示词不存在',
  /** 写入携带的版本已过期：保留编辑内容，允许另存。 */
  LIBRARY_REVISION_CONFLICT: '内容已在别处更新，请另存或刷新后重试',
  /** 条目不属于当前项目/范围。 */
  LIBRARY_SCOPE_MISMATCH: '条目不属于当前项目，拒绝访问',
  /** 提示词模板存储损坏：保留原文件，暂停写入与孤儿回收。 */
  LIBRARY_STORE_CORRUPT: '提示词模板存储损坏，已保留原文件并停止写入',
  /** 库内独立资源缺失或损坏；读取索引失败时暂停回收。 */
  LIBRARY_ASSET_MISSING: '库内资源缺失或已损坏，请重新选择',
  /** 库内资源超过单文件上限。 */
  LIBRARY_ASSET_TOO_LARGE: '资源超过单文件容量上限',
  /** 保存内容超过可恢复容量上限（不静默截断）。 */
  LIBRARY_CONTENT_TOO_LARGE: '内容超过可保存容量上限，未保存',
  /** 保存的引用/正文区间不一致，拒绝写入。 */
  LIBRARY_REF_INVALID: '引用与正文不一致，拒绝保存',
  /** 同一任务已有启动中请求，去重拒绝。 */
  LIBRARY_RUN_DUPLICATE: '该任务正在启动，请稍候',
  /** 启动请求缺少 taskId/requestId。 */
  LIBRARY_RUN_INVALID: '任务启动请求无效',
  // 数据安全（M9 第一阶段：加密、密钥管理、迁移、备份恢复的错误语义）
  /** 系统安全存储（钥匙串 / DPAPI / 密钥环）暂不可用或已锁定；原数据保留。 */
  STORAGE_KEY_UNAVAILABLE: '系统安全存储暂不可用，已保留原数据；解锁后请重试',
  /** 用户取消了系统钥匙串授权；原数据保留，可稍后重试。 */
  STORAGE_UNLOCK_CANCELLED: '已取消解锁，原数据仍保留在本地',
  /** 已有加密数据但找不到对应密钥；不会自动生成新密钥覆盖。 */
  STORAGE_KEY_MISSING: '找不到解密密钥，原数据已保留；请恢复密钥或从备份恢复',
  /** 密钥或数据格式校验失败（损坏 / 被篡改 / 与当前实例不匹配）。 */
  STORAGE_INTEGRITY_FAILED: '数据完整性校验失败，原数据已保留，请检查备份或重试',
  /** 数据或加密格式版本高于当前应用支持范围。 */
  STORAGE_FORMAT_UNSUPPORTED: '数据格式版本不受支持，已停止操作并保留原数据',
  /** 数据库文件损坏或无法打开。 */
  STORAGE_DB_CORRUPT: '数据库文件损坏或无法打开，原文件已保留',
  /** 数据迁移中断（应用退出 / 崩溃 / 用户取消），可安全续跑。 */
  STORAGE_MIGRATION_INTERRUPTED: '数据迁移被中断，原数据未改动，可安全重试续跑',
  /** 数据迁移失败；原始明文数据保持不变。 */
  STORAGE_MIGRATION_FAILED: '数据迁移失败，原始数据已保留',
  /** 备份版本不受当前应用支持。 */
  STORAGE_BACKUP_VERSION_UNSUPPORTED: '备份文件版本不受支持，未做任何修改',
  /** 恢复凭据（口令）错误或备份文件损坏。 */
  STORAGE_BACKUP_CREDENTIAL_INVALID: '恢复凭据错误或备份文件已损坏，原数据未改动',
  /** 磁盘空间不足，无法完成迁移或恢复。 */
  STORAGE_DISK_FULL: '磁盘空间不足，已中止操作并保留原数据',
  /** 恢复目标已有数据，拒绝覆盖。 */
  STORAGE_RESTORE_CONFLICT: '目标目录已有数据，已拒绝覆盖；请选择空目录或先备份',
  /** 恢复失败；原有安装数据保持不变。 */
  STORAGE_RESTORE_FAILED: '恢复失败，原有数据未改动',
  /** 恢复完成后需要用户重新填写或授权凭据（API Key / 远程配对 / MCP 配置）。 */
  STORAGE_REAUTH_REQUIRED: '已恢复数据；API Key 与远程配对等凭据需要重新填写或授权',
  /** 跨安装恢复后尚未在当前安装重新绑定/授权工作区；拒绝访问原工作区。 */
  WORKSPACE_REAUTH_REQUIRED: '工作区需要重新绑定或授权后才能访问，历史会话与内部数据仍可查看',
  /** 重新绑定的项目目录无效（不存在、类型不符、受限根路径或路径校验失败）。 */
  WORKSPACE_BINDING_INVALID: '所选项目目录无效，无法绑定为工作区',
  /** 项目工作区只授予了只读权限；写操作需要用户显式重新授权读写。 */
  WORKSPACE_READ_ONLY: '工作区为只读授权，无法写入或执行会产生副作用的操作；请先将项目重新授权为读写',
  /** 项目工作区目录不存在、被移动或类型变化，需要重新绑定。 */
  WORKSPACE_DIR_MISSING: '项目工作区目录不存在或已移动，请重新绑定项目目录',
  /** 外部引用处于待逐项授权状态，拒绝访问。 */
  LINK_AUTHORIZATION_PENDING: '外部引用等待重新授权，请逐项选择只读或读写权限',
  /** 外部引用只有只读授权，写操作必须由用户重新授权为读写。 */
  LINK_READ_ONLY: '外部引用为只读授权，无法写入；请先授权该引用为读写',
  // Rust Core（R1 协议契约）：与 packages/protocol/src/rust-core/contract.json 及 Rust nioma-protocol 逐项一致。
  CORE_UNAVAILABLE: '核心服务不可用',
  CORE_VERSION_UNSUPPORTED: '协议版本不兼容',
  CORE_CANCELLED: '请求已取消',
  CORE_TIMEOUT: '请求超时',
  CORE_BUSY: '核心服务繁忙',
  CORE_INVALID_REQUEST: '请求格式无效',
  CORE_METHOD_NOT_FOUND: '方法不存在',
  CORE_UNAUTHORIZED: '未授权访问核心服务',
  CORE_NOT_READY: '核心服务尚未就绪',
  CORE_SHUTTING_DOWN: '核心服务正在关闭',
  CORE_NODE_HOST_UNAVAILABLE: 'Node Agent 宿主不可用',
  CORE_NODE_HOST_FAILED: 'Node Agent 宿主异常退出',
  CORE_FRAME_TOO_LARGE: '消息帧超过上限',
} as const

export type ErrorCode = keyof typeof ERROR_CODES

/** `CODE: 中文说明`，可附带细节。 */
export function describeError(code: ErrorCode, detail?: string): string {
  const base = `${code}: ${ERROR_CODES[code]}`
  return detail ? `${base}（${detail}）` : base
}