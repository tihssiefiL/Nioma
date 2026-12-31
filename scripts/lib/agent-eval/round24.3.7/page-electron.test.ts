import { describe, expect, it } from 'vitest'
import { pageCheckAvailable, runRealPageCheck } from './page-check-runner'

const availability = pageCheckAvailable()

describe('Round 24.3.7 真实页面能力（Electron + 真实 PageSessionService + 本地受控 HTML）', () => {
  it.skipIf(!availability.available)(
    '真实工具检查全部通过（摘要 / 导航失效 / 异步 / 组合截图 / 表单 / 失败与权限边界 / Mock 契约一致）',
    () => {
      const result = runRealPageCheck(150_000)
      expect(result.available).toBe(true)
      const failed = result.checks.filter((item) => !item.ok)
      expect(failed, JSON.stringify(failed)).toEqual([])
      expect(result.checks.length).toBeGreaterThanOrEqual(15)
      const names = result.checks.map((item) => item.name)
      for (const required of [
        'open_summary',
        'open_reuse_tab',
        'nav_after_click',
        'stale_ref_rejected',
        'act_async_pending',
        'extract_screenshot_skipped_while_busy',
        'wait_matched_with_evidence_and_summary',
        'wait_timeout',
        'extract_with_screenshot_same_state',
        'screenshot_reflects_page',
        'form_fill_select_submit',
        'operation_failures_explicit',
        'load_failure_explicit',
        'untrusted_page_cannot_escape',
        'local_page_nioma_protocol',
        'mock_contract_parity',
        'close_then_operate_fails',
      ]) {
        expect(names, `missing check: ${required}`).toContain(required)
      }
    },
    180_000,
  )
})
