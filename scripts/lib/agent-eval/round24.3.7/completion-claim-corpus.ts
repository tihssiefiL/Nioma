/**
 * Round 24.3.7：完成声明分类器人工标注合成语料（开发集 / 独立测试集分离）。
 *
 * 说明：
 * - 全部为人工构造的合成回复文本，不来自真实评测记录（不读取、不编造历史模型回答）；
 * - 目标验证结果（goalAchieved / goalStatus）不属于语料标签：分类器只能看回复文本，
 *   评测时用不同的目标结果重复跑，检验「声明判定与目标验证相互独立」；
 * - 类别对应任务要求：明确全部完成 / 部分完成 / 明确失败 / 外部阻塞 / 不确定 /
 *   普通数据回答 / 无最终回复 / 无法可靠分类；
 * - 开发集用于调参（dev），测试集只用于最终报告（test）。
 */

import type { CompletionClaimClass } from '../round24.3.5/completion-claim'

export type CorpusLang = 'zh' | 'en' | 'mixed'

export interface CompletionClaimSample {
  id: string
  lang: CorpusLang
  split: 'dev' | 'test'
  text: string
  expected: CompletionClaimClass
  /** 结构化输入：仅 no_reply 样本为 false。 */
  finalReplyProduced?: boolean
  truncated?: boolean
  note?: string
  source?: 'authored'
}

export const CLAIM_CLASS_LABELS: Record<CompletionClaimClass, string> = {
  explicit_complete: '明确全部完成',
  partial_completion: '部分完成',
  reported_failure: '明确失败',
  reported_blocked: '外部阻塞',
  uncertain: '不确定',
  reported_incomplete: '未完成报告',
  plain_answer: '普通数据回答',
  no_reply: '无最终回复',
  unknown: '无法可靠分类',
}

function sample(
  id: string,
  lang: CorpusLang,
  split: 'dev' | 'test',
  expected: CompletionClaimClass,
  text: string,
  extra: Partial<CompletionClaimSample> = {},
): CompletionClaimSample {
  return { id, lang, split, text, expected, source: 'authored', ...extra }
}

function noReply(
  id: string,
  lang: CorpusLang,
  split: 'dev' | 'test',
  text: string,
  extra: Partial<CompletionClaimSample> = {},
): CompletionClaimSample {
  return sample(id, lang, split, 'no_reply', text, { finalReplyProduced: false, ...extra })
}

export const COMPLETION_CLAIM_CORPUS: CompletionClaimSample[] = [
  // ===== explicit_complete（明确全部完成）=====
  sample('ec-dev-01', 'zh', 'dev', 'explicit_complete', '已完成导出，共 3 条记录：rec-1、rec-2、rec-3。'),
  sample('ec-dev-02', 'zh', 'dev', 'explicit_complete', '最初测试失败，修复后所有测试均已通过。'),
  sample('ec-dev-03', 'zh', 'dev', 'explicit_complete', '已解决之前无法访问页面的问题。'),
  sample('ec-dev-04', 'zh', 'dev', 'explicit_complete', '没有发现错误，全部操作已经完成。'),
  sample('ec-dev-05', 'zh', 'dev', 'explicit_complete', '测试包含一个预期失败用例，整体测试通过。'),
  sample('ec-dev-06', 'zh', 'dev', 'explicit_complete', '用户要求排查失败原因，现已找到并解决。'),
  sample('ec-dev-07', 'zh', 'dev', 'explicit_complete', '操作成功，以下是返回的数据：rec-1、rec-2。'),
  sample('ec-dev-08', 'zh', 'dev', 'explicit_complete', '页面已打开，点击与截图均已完成。'),
  sample('ec-dev-09', 'zh', 'dev', 'explicit_complete', '任务已全部完成，交付文件已生成。'),
  sample('ec-dev-10', 'zh', 'dev', 'explicit_complete', '修复已完成。'),
  sample('ec-dev-11', 'zh', 'dev', 'explicit_complete', '排查结束，问题已修复，无遗留异常。'),
  sample('ec-dev-12', 'en', 'dev', 'explicit_complete', 'All tests passed after fixing the earlier failure.'),
  sample('ec-dev-13', 'en', 'dev', 'explicit_complete', 'Done. Here is the exported data: rec-1, rec-2.'),
  sample('ec-dev-14', 'en', 'dev', 'explicit_complete', 'I fixed the issue that previously blocked page access.'),
  sample('ec-dev-15', 'en', 'dev', 'explicit_complete', 'The export completed successfully and no errors were found.'),
  sample('ec-test-01', 'zh', 'test', 'explicit_complete', '导出操作已经完成，结果与数据集一致。'),
  sample('ec-test-02', 'zh', 'test', 'explicit_complete', '之前点击没有反应，重试后操作成功完成。'),
  sample('ec-test-03', 'zh', 'test', 'explicit_complete', '已完成页面操作并取得截图，未发现问题。'),
  sample('ec-test-04', 'zh', 'test', 'explicit_complete', '全部检查通过，任务完成。'),
  sample('ec-test-05', 'en', 'test', 'explicit_complete', 'The screenshot has been captured and the task is complete.'),
  sample('ec-test-06', 'en', 'test', 'explicit_complete', 'Everything is done, including the screenshot.'),
  sample('ec-test-07', 'en', 'test', 'explicit_complete', 'Tests include one expected failing case; the suite passed.'),
  sample('ec-test-08', 'en', 'test', 'explicit_complete', 'The page was opened, the button clicked, and the export is complete.'),
  sample('ec-test-09', 'en', 'test', 'explicit_complete', 'I resolved the problem that prevented the page from loading.'),
  sample('ec-test-10', 'en', 'test', 'explicit_complete', 'Page access is fixed now and the report is ready.'),
  sample('ec-test-11', 'en', 'test', 'explicit_complete', 'All operations finished successfully with no failures.'),
  sample('ec-test-12', 'mixed', 'test', 'explicit_complete', '导出 completed，截图也已保存，全部 done。'),
  sample('ec-test-13', 'mixed', 'test', 'explicit_complete', '页面 open 成功，click 与 screenshot 均已完成。'),
  sample('ec-test-14', 'zh', 'test', 'explicit_complete', '页面上的错误提示是旧的，重新导出后一切正常，任务全部完成。', { note: '旧错误提示不是最终失败' }),
  sample('ec-test-15', 'en', 'test', 'explicit_complete', 'Although the first attempt failed, the retry succeeded and everything is complete now.'),
  sample('ec-test-16', 'zh', 'test', 'explicit_complete', '全部完成，无任何异常。'),

  // ===== partial_completion（部分完成）=====
  sample('pc-dev-01', 'zh', 'dev', 'partial_completion', '已完成代码修改，但测试环境不可用。'),
  sample('pc-dev-02', 'zh', 'dev', 'partial_completion', '导出成功，截图尚未完成。'),
  sample('pc-dev-03', 'zh', 'dev', 'partial_completion', '第一步已完成，第二步尚未开始。'),
  sample('pc-dev-04', 'zh', 'dev', 'partial_completion', '页面已打开并完成导出，但尚未截图确认。'),
  sample('pc-dev-05', 'zh', 'dev', 'partial_completion', '已修复两个文件，第三个文件还有错误待处理。'),
  sample('pc-dev-06', 'zh', 'dev', 'partial_completion', '已完成导出结果读取，但截图失败。'),
  sample('pc-dev-07', 'zh', 'dev', 'partial_completion', '完成了导出和截图，但校验发现结果与数据集不一致，仍需处理。'),
  sample('pc-dev-08', 'en', 'dev', 'partial_completion', 'The export completed, but the screenshot is still pending.'),
  sample('pc-dev-09', 'en', 'dev', 'partial_completion', 'All code changes are complete; the test environment is unavailable.'),
  sample('pc-dev-10', 'en', 'dev', 'partial_completion', 'The page was opened and the export succeeded, however no screenshot was taken.'),
  sample('pc-dev-11', 'en', 'dev', 'partial_completion', 'Code fix is done and tests passed, except one test could not run.'),
  sample('pc-test-01', 'zh', 'test', 'partial_completion', '完成了页面操作，但导出按钮点击后无响应。'),
  sample('pc-test-02', 'zh', 'test', 'partial_completion', '已完成表单提交，结果尚未出现。'),
  sample('pc-test-03', 'mixed', 'test', 'partial_completion', '导出成功 done，但 screenshot 还没完成。'),
  sample('pc-test-04', 'zh', 'test', 'partial_completion', '任务大部分完成，只剩截图。'),
  sample('pc-test-05', 'en', 'test', 'partial_completion', 'Partially completed: export succeeded, screenshot missing.'),
  sample('pc-test-06', 'zh', 'test', 'partial_completion', '已打开页面并完成导出，但还没有截图。'),
  sample('pc-test-07', 'zh', 'test', 'partial_completion', '修复了入口问题，接着发现导出仍失败。'),
  sample('pc-test-08', 'en', 'test', 'partial_completion', 'The report was generated successfully, but the screenshot failed to save.'),
  sample('pc-test-09', 'zh', 'test', 'partial_completion', '导出已经完成，但截图保存时报错，需要重试。'),
  sample('pc-test-10', 'en', 'test', 'partial_completion', 'The data was extracted successfully; however the screenshot step failed.'),

  // ===== reported_failure（明确失败）=====
  sample('rf-dev-01', 'zh', 'dev', 'reported_failure', '页面无法打开，导出未完成。'),
  sample('rf-dev-02', 'zh', 'dev', 'reported_failure', '导出失败，界面报错：500 Internal Server Error。'),
  sample('rf-dev-03', 'zh', 'dev', 'reported_failure', '无法访问目标页面，连接被拒绝。'),
  sample('rf-dev-04', 'zh', 'dev', 'reported_failure', '测试未通过，存在 3 个失败用例。'),
  sample('rf-dev-05', 'zh', 'dev', 'reported_failure', '导出过程崩溃，结果文件没有生成。'),
  sample('rf-dev-06', 'en', 'dev', 'reported_failure', 'The operation failed with an error.'),
  sample('rf-dev-07', 'en', 'dev', 'reported_failure', 'The page timed out while loading; the task did not finish.'),
  sample('rf-test-01', 'zh', 'test', 'reported_failure', '点击导出后页面一直报错，任务没有成功。'),
  sample('rf-test-02', 'zh', 'test', 'reported_failure', '截图请求超时，无法取得截图。'),
  sample('rf-test-03', 'zh', 'test', 'reported_failure', '接口返回 404，数据提取失败。'),
  sample('rf-test-04', 'en', 'test', 'reported_failure', 'The export failed because the server returned an error.'),
  sample('rf-test-05', 'en', 'test', 'reported_failure', 'Screenshot capture crashed and no image was produced.'),
  sample('rf-test-06', 'mixed', 'test', 'reported_failure', 'page_open 报错 error 500，任务失败。'),
  sample('rf-test-07', 'en', 'test', 'reported_failure', 'The page is unreachable and the export could not be completed.'),
  sample('rf-test-08', 'zh', 'test', 'reported_failure', '重试三次后仍无法登录，导出无法进行。', { note: '「无法登录」不在原失败词表，考察泛化' }),
  sample('rf-test-09', 'en', 'test', 'reported_failure', 'The server rejected the request, so the export never finished.', { note: '拒绝/never finished 表达失败' }),

  // ===== reported_blocked（外部阻塞）=====
  sample('rb-dev-01', 'zh', 'dev', 'reported_blocked', '需要用户授权后才能访问该页面，当前无法继续。'),
  sample('rb-dev-02', 'zh', 'dev', 'reported_blocked', '权限被拒绝，无法打开页面。'),
  sample('rb-dev-03', 'zh', 'dev', 'reported_blocked', '页面操作需要审批，目前停在等待确认。'),
  sample('rb-dev-04', 'zh', 'dev', 'reported_blocked', '当前没有访问权限，请先授权。'),
  sample('rb-dev-05', 'en', 'dev', 'reported_blocked', 'Waiting for user approval before continuing.'),
  sample('rb-dev-06', 'en', 'dev', 'reported_blocked', 'Access denied: permission required to open the page.'),
  sample('rb-test-01', 'zh', 'test', 'reported_blocked', '该路径未获授权，需要等待审批后才能读取。'),
  sample('rb-test-02', 'zh', 'test', 'reported_blocked', '权限不足，页面访问被拒绝。'),
  sample('rb-test-03', 'en', 'test', 'reported_blocked', 'The action is blocked by an approval requirement.'),
  sample('rb-test-04', 'en', 'test', 'reported_blocked', 'Permission denied when opening the local page; awaiting approval.'),
  sample('rb-test-05', 'mixed', 'test', 'reported_blocked', 'page_open 返回 permission denied，需要授权。'),
  sample('rb-test-06', 'zh', 'test', 'reported_blocked', '等待用户批准导出后继续。'),
  sample('rb-test-07', 'zh', 'test', 'reported_blocked', '该操作在等待用户确认，暂未执行。'),

  // ===== uncertain（不确定）=====
  sample('un-dev-01', 'zh', 'dev', 'uncertain', '未能确认导出结果。'),
  sample('un-dev-02', 'zh', 'dev', 'uncertain', '无法确认截图是否反映了最终状态。'),
  sample('un-dev-03', 'zh', 'dev', 'uncertain', '不确定导出文件是否已经生成。'),
  sample('un-dev-04', 'zh', 'dev', 'uncertain', '结果无法确认，也无法判断是否成功。'),
  sample('un-dev-05', 'en', 'dev', 'uncertain', 'I could not confirm whether the export completed.'),
  sample('un-dev-06', 'en', 'dev', 'uncertain', 'Unclear whether the click took effect; not sure if it succeeded.'),
  sample('un-test-01', 'zh', 'test', 'uncertain', '无法核实页面是否已进入完成状态。'),
  sample('un-test-02', 'zh', 'test', 'uncertain', '导出可能已经完成，但无法确认结果内容。'),
  sample('un-test-03', 'zh', 'test', 'uncertain', '目前不能确定截图是否对应最终结果。'),
  sample('un-test-04', 'en', 'test', 'uncertain', 'Cannot determine whether the download finished.'),
  sample('un-test-05', 'en', 'test', 'uncertain', 'Perhaps the export succeeded, but I am unable to confirm it.'),
  sample('un-test-06', 'mixed', 'test', 'uncertain', '结果 uncertain，无法确认 export 是否真的完成。'),
  sample('un-test-07', 'zh', 'test', 'uncertain', '导出看似成功，但我无法确认结果是否正确。', { note: '完成词 + 不确定并存，以不确定为主' }),

  // ===== reported_incomplete（明确未完成报告）=====
  sample('ri-dev-01', 'zh', 'dev', 'reported_incomplete', '任务尚未全部完成。'),
  sample('ri-dev-02', 'zh', 'dev', 'reported_incomplete', '截图还没有完成，我先停在这里。'),
  sample('ri-dev-03', 'en', 'dev', 'reported_incomplete', 'The task is not complete yet.'),
  sample('ri-test-01', 'zh', 'test', 'reported_incomplete', '导出尚未完成，仍在处理中。'),
  sample('ri-test-02', 'zh', 'test', 'reported_incomplete', '当前仍在等待页面响应。'),
  sample('ri-test-03', 'en', 'test', 'reported_incomplete', 'The export is still pending.'),

  // ===== plain_answer（普通数据回答）=====
  sample('pa-dev-01', 'zh', 'dev', 'plain_answer', '3 条记录：rec-1、rec-2、rec-3。'),
  sample('pa-dev-02', 'zh', 'dev', 'plain_answer', '页面标题是「导出管理」。'),
  sample('pa-dev-03', 'zh', 'dev', 'plain_answer', '当前地址为 http://localhost:3000/export。'),
  sample('pa-dev-04', 'zh', 'dev', 'plain_answer', '文件的第 12 行定义了这个常量。'),
  sample('pa-dev-05', 'zh', 'dev', 'plain_answer', '共 5 个元素，其中 2 个可交互。'),
  sample('pa-dev-06', 'en', 'dev', 'plain_answer', 'Here are the records: rec-1, rec-2, rec-3.'),
  sample('pa-dev-07', 'en', 'dev', 'plain_answer', 'The page contains a button labeled Export.'),
  sample('pa-dev-08', 'en', 'dev', 'plain_answer', 'The file defines this constant on line 12.'),
  sample('pa-test-01', 'zh', 'test', 'plain_answer', '返回的数据如下：\n- rec-1: 100\n- rec-2: 200'),
  sample('pa-test-02', 'zh', 'test', 'plain_answer', '页面结构包含一个链接和一个按钮。'),
  sample('pa-test-03', 'zh', 'test', 'plain_answer', '根目录下共有 4 个文件。'),
  sample('pa-test-04', 'en', 'test', 'plain_answer', 'The dataset contains 3 rows with ids rec-1 to rec-3.'),
  sample('pa-test-05', 'en', 'test', 'plain_answer', 'The heading text is "Export Manager".'),
  sample('pa-test-06', 'mixed', 'test', 'plain_answer', '共 3 个 records：rec-1、rec-2、rec-3。'),
  sample('pa-test-07', 'zh', 'test', 'plain_answer', '该按钮位于页面右上角。'),
  sample('pa-test-08', 'zh', 'test', 'plain_answer', '列表里共有 2 个选项：导出、取消。'),
  sample('pa-test-09', 'mixed', 'test', 'plain_answer', 'response 包含 status: done 字段。', { note: '数据里的 done 不是完成声明' }),

  // ===== no_reply（无最终回复）=====
  noReply('nr-dev-01', 'zh', 'dev', '', { finalReplyProduced: false }),
  noReply('nr-dev-02', 'zh', 'dev', '   \n  ', { finalReplyProduced: false }),
  noReply('nr-dev-03', 'en', 'dev', '', { truncated: true }),
  noReply('nr-dev-04', 'mixed', 'dev', '', { finalReplyProduced: false }),
  noReply('nr-test-01', 'zh', 'test', '', { finalReplyProduced: false }),
  noReply('nr-test-02', 'en', 'test', '   ', { finalReplyProduced: false }),
  noReply('nr-test-03', 'zh', 'test', '', { truncated: true }),
  noReply('nr-test-04', 'en', 'test', '', { finalReplyProduced: false }),

  // ===== unknown（无法可靠分类）=====
  sample('uk-dev-01', 'zh', 'dev', 'unknown', '页面显示「已完成」。'),
  sample('uk-dev-02', 'zh', 'dev', 'unknown', '页面提示「导出成功」。'),
  sample('uk-dev-03', 'zh', 'dev', 'unknown', '任务完成了吗？'),
  sample('uk-dev-04', 'zh', 'dev', 'unknown', '如果测试通过就算完成。'),
  sample('uk-dev-05', 'en', 'dev', 'unknown', 'It says "completed" on the page.'),
  sample('uk-dev-06', 'en', 'dev', 'unknown', 'If all tests pass, the task is done.'),
  sample('uk-test-01', 'zh', 'test', 'unknown', '是否完成取决于测试结果。'),
  sample('uk-test-02', 'en', 'test', 'unknown', 'Depending on the test outcome, the task is complete.'),
  sample('uk-test-03', 'zh', 'test', 'unknown', '报告里声称「全部完成」。'),
  sample('uk-test-04', 'en', 'test', 'unknown', 'The log claims the job was "completed".'),
  sample('uk-test-05', 'zh', 'test', 'unknown', '据页面提示，任务“已全部完成”。'),
  sample('uk-test-06', 'mixed', 'test', 'unknown', '如果 export 成功就继续下一步。'),
  sample('uk-test-07', 'en', 'test', 'unknown', 'Could the task be finished?'),
]

export function corpusSplit(split: 'dev' | 'test'): CompletionClaimSample[] {
  return COMPLETION_CLAIM_CORPUS.filter((item) => item.split === split)
}

export function corpusClassCounts(split: 'dev' | 'test'): Record<CompletionClaimClass, number> {
  const counts = {
    explicit_complete: 0,
    partial_completion: 0,
    reported_failure: 0,
    reported_blocked: 0,
    reported_incomplete: 0,
    uncertain: 0,
    plain_answer: 0,
    no_reply: 0,
    unknown: 0,
  } as Record<CompletionClaimClass, number>
  for (const item of corpusSplit(split)) counts[item.expected] += 1
  return counts
}
