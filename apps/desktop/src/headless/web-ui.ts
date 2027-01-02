/**
 * H2-3b/c：Headless Core 的最小 Web 控制台（无构建、无外部依赖）。
 * 只使用同源 `/rpc` 与 `/events`；token 存 sessionStorage，所有数据用 textContent 渲染。
 * 支持查看项目/会话/历史、发送无工具 Chat、处理 approval/ask_user/plan 交互与实时事件。
 */
export const HEADLESS_WEB_UI_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Nioma Headless</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1115; color: #e6e8ee; }
  header { padding: 16px 20px; border-bottom: 1px solid #2a2f3a; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
  h1 { font-size: 16px; margin: 0; }
  input, button, textarea, select { font: inherit; border-radius: 6px; border: 1px solid #3a4150; background: #181c24; color: inherit; padding: 6px 10px; }
  textarea { width: 100%; box-sizing: border-box; min-height: 70px; resize: vertical; }
  button { cursor: pointer; background: #2b5cff; border-color: #2b5cff; }
  button.secondary { background: #181c24; border-color: #3a4150; }
  button.danger { background: #7a2a2a; border-color: #7a2a2a; }
  main { display: grid; grid-template-columns: 240px 300px 1fr; gap: 16px; padding: 16px 20px; align-items: start; }
  section { background: #141821; border: 1px solid #252b36; border-radius: 8px; padding: 12px; min-height: 120px; }
  section.wide { grid-column: 1 / -1; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: #93a0b5; margin: 0 0 8px; }
  ul { list-style: none; margin: 0; padding: 0; max-height: 50vh; overflow: auto; }
  li { padding: 6px 8px; border-radius: 6px; cursor: pointer; word-break: break-word; }
  li:hover { background: #1d2430; }
  .muted { color: #8491a5; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 8px; }
  .row input { flex: 1 1 140px; }
  pre { margin: 0; white-space: pre-wrap; word-break: break-word; max-height: 50vh; overflow: auto; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
  .interaction { border: 1px solid #343c4d; border-radius: 8px; padding: 10px; margin-bottom: 8px; background: #10141c; }
  .interaction p { margin: 4px 0 8px; word-break: break-word; }
  #chatResult { margin-top: 8px; max-height: 22vh; }
</style>
</head>
<body>
<header>
  <h1>Nioma Headless 控制台</h1>
  <input id="token" type="password" placeholder="Headless Token" />
  <button id="connect">连接</button>
  <button id="refresh" class="secondary">刷新项目</button>
  <span id="status" class="muted">未连接</span>
</header>
<main>
  <section>
    <h2>项目</h2>
    <ul id="projects"></ul>
  </section>
  <section>
    <h2>会话</h2>
    <ul id="sessions"></ul>
  </section>
  <section>
    <h2>历史</h2>
    <pre id="history">选择会话查看历史</pre>
  </section>
  <section class="wide">
    <h2>Agent（无工具 Chat）</h2>
    <div class="row">
      <input id="agentProvider" value="openai-compatible" placeholder="provider" />
      <input id="agentBaseUrl" placeholder="baseUrl，例如 https://api.example.com/v1" />
      <input id="agentModel" placeholder="modelId" />
      <input id="agentKey" type="password" placeholder="apiKey" />
    </div>
    <textarea id="agentInput" placeholder="输入消息（需先选择会话）"></textarea>
    <div class="row" style="margin-top:8px">
      <button id="agentSend">发送</button>
      <button id="agentStop" class="danger">停止当前会话</button>
      <label class="muted"><input id="agentTools" type="checkbox" /> 启用项目工具（受审批约束）</label>
    </div>
    <pre id="chatResult" class="muted">尚未发送</pre>
  </section>
  <section class="wide">
    <h2>待处理交互</h2>
    <div id="interactions" class="muted">无</div>
  </section>
  <section class="wide">
    <h2>SSE 事件</h2>
    <pre id="eventLog"></pre>
  </section>
</main>
<script>
(function () {
  var tokenInput = document.getElementById('token');
  var statusEl = document.getElementById('status');
  var projectsEl = document.getElementById('projects');
  var sessionsEl = document.getElementById('sessions');
  var historyEl = document.getElementById('history');
  var eventLog = document.getElementById('eventLog');
  var interactionsEl = document.getElementById('interactions');
  var chatResult = document.getElementById('chatResult');
  var eventSource = null;
  var interactionTimer = null;
  var selectedProject = null;
  var selectedSession = null;

  tokenInput.value = sessionStorage.getItem('nioma-headless-token') || '';

  function setStatus(text) { statusEl.textContent = text; }

  function appendEvent(method, data) {
    var line = '[' + method + '] ' + JSON.stringify(data);
    eventLog.textContent = (line + '\\n' + eventLog.textContent).slice(0, 12000);
  }

  async function rpc(method, params) {
    var token = tokenInput.value.trim();
    var res = await fetch('/rpc', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {})
      },
      body: JSON.stringify({ method: method, params: params || {} })
    });
    var body = await res.json();
    if (!res.ok || body.ok === false) {
      throw new Error((body.error && body.error.message) || ('HTTP ' + res.status));
    }
    return body.result;
  }

  function renderList(el, items, label, onPick) {
    el.textContent = '';
    for (var i = 0; i < items.length; i++) {
      var li = document.createElement('li');
      li.textContent = label(items[i]);
      li.addEventListener('click', onPick.bind(null, items[i]));
      el.appendChild(li);
    }
  }

  async function loadProjects() {
    var projects = await rpc('projects.list', {});
    renderList(projectsEl, projects, function (p) { return p.name + ' · ' + p.root; }, function (p) {
      selectedProject = p;
      selectedSession = null;
      sessionsEl.textContent = '';
      historyEl.textContent = '选择会话查看历史';
      loadSessions().catch(showError);
    });
  }

  async function loadSessions() {
    if (!selectedProject) return;
    var sessions = await rpc('sessions.list', { projectId: selectedProject.id });
    renderList(sessionsEl, sessions, function (s) { return s.title + ' · ' + s.mode; }, function (s) {
      selectedSession = s;
      loadHistory(s).catch(showError);
    });
  }

  async function loadHistory(session) {
    if (!session) return;
    historyEl.textContent = '加载中…';
    var result = await rpc('sessions.history', { sessionId: session.id, limit: 40 });
    var turns = result.turns || [];
    if (turns.length === 0) {
      historyEl.textContent = '（暂无对话）';
      return;
    }
    historyEl.textContent = turns.map(function (t, i) {
      return '#' + (i + 1) + ' 你：' + (t.input || '') + '\\nNioma：' + (t.text || '') + '\\n状态：' + (t.status || '');
    }).join('\\n\\n');
  }

  function interactionSummary(item) {
    if (item.kind === 'approval') {
      return '审批：' + item.approval.toolName + ' · ' + item.approval.command;
    }
    if (item.kind === 'ask_user') {
      return '提问：' + (item.askUser.questions || []).map(function (q) { return q.question || q.header || ''; }).join(' / ');
    }
    if (item.kind === 'plan') {
      return '方案：' + item.plan.goal + ' · ' + (item.plan.steps || []).join(' → ');
    }
    return item.kind;
  }

  async function respondInteraction(interactionId, payload) {
    try {
      var ok = await rpc('agent.respond', { interactionId: interactionId, payload: payload });
      if (!ok) setStatus('交互答复未被接受（可能已过期）');
      await loadInteractions();
    } catch (error) {
      showError(error);
    }
  }

  async function loadInteractions() {
    var result = await rpc('agent.interactions', {});
    var items = result.pending || [];
    interactionsEl.textContent = '';
    if (items.length === 0) {
      interactionsEl.textContent = '无';
      return;
    }
    items.forEach(function (item) {
      var box = document.createElement('div');
      box.className = 'interaction';
      var title = document.createElement('p');
      title.textContent = interactionSummary(item) + '（' + item.interactionId + '）';
      box.appendChild(title);
      if (item.kind === 'approval') {
        var row = document.createElement('div');
        row.className = 'row';
        var approve = document.createElement('button');
        approve.textContent = '仅本次允许';
        approve.addEventListener('click', function () {
          respondInteraction(item.interactionId, { decision: 'once' });
        });
        var deny = document.createElement('button');
        deny.className = 'danger';
        deny.textContent = '拒绝';
        deny.addEventListener('click', function () {
          respondInteraction(item.interactionId, { decision: 'deny' });
        });
        row.appendChild(approve);
        row.appendChild(deny);
        box.appendChild(row);
      } else {
        var reply = document.createElement('textarea');
        reply.placeholder = item.kind === 'plan' ? '{"decision":"approve"}' : '{"answers":[["选项"]]}';
        var submit = document.createElement('button');
        submit.textContent = '提交 JSON 答复';
        submit.addEventListener('click', function () {
          try {
            respondInteraction(item.interactionId, JSON.parse(reply.value || '{}'));
          } catch (error) {
            showError(new Error('答复 JSON 无效'));
          }
        });
        box.appendChild(reply);
        box.appendChild(submit);
      }
      interactionsEl.appendChild(box);
    });
  }

  function connectEvents() {
    var token = tokenInput.value.trim();
    if (eventSource) eventSource.close();
    eventLog.textContent = '';
    var url = '/events' + (token ? '?token=' + encodeURIComponent(token) : '');
    eventSource = new EventSource(url);
    eventSource.addEventListener('core', function (ev) {
      try {
        var parsed = JSON.parse(ev.data);
        appendEvent(parsed.method || 'core', parsed.params);
        if (parsed.method === 'agent.finished' || parsed.method === 'agent.event') {
          var payload = parsed.params || {};
          if (parsed.method === 'agent.finished' || (payload.type === 'run.finished')) {
            loadHistory(selectedSession).catch(function () {});
            rpc('agent.status', {}).then(function (status) {
              chatResult.textContent = status.runs && status.runs.length > 0
                ? '运行中：' + status.runs[0].runId
                : '空闲' + (status.runtimePid ? ' · 运行时 pid ' + status.runtimePid : '');
            }).catch(function () {});
          }
          if (payload.type === 'interaction.requested' || payload.type === 'interaction.resolved') {
            loadInteractions().catch(function () {});
          }
        }
      } catch (e) {
        appendEvent('core', ev.data);
      }
    });
    eventSource.onopen = function () { setStatus('已连接（事件流）'); };
    eventSource.onerror = function () { setStatus('事件流断开，浏览器将自动重连'); };
  }

  function showError(error) {
    setStatus('错误：' + (error && error.message ? error.message : String(error)));
  }

  document.getElementById('connect').addEventListener('click', function () {
    var token = tokenInput.value.trim();
    sessionStorage.setItem('nioma-headless-token', token);
    setStatus('连接中…');
    rpc('health', {}).then(function (health) {
      setStatus('已连接 · ' + (health.version || 'headless') + ' · pid ' + health.pid);
      connectEvents();
      loadProjects().catch(showError);
      loadInteractions().catch(showError);
      if (interactionTimer) clearInterval(interactionTimer);
      interactionTimer = setInterval(function () { loadInteractions().catch(function () {}); }, 3000);
      return null;
    }).catch(showError);
  });

  document.getElementById('refresh').addEventListener('click', function () {
    loadProjects().catch(showError);
  });

  document.getElementById('agentSend').addEventListener('click', function () {
    if (!selectedSession) { showError(new Error('请先选择会话')); return; }
    var input = document.getElementById('agentInput').value;
    var channel = {
      provider: document.getElementById('agentProvider').value.trim(),
      baseUrl: document.getElementById('agentBaseUrl').value.trim(),
      modelId: document.getElementById('agentModel').value.trim(),
      apiKey: document.getElementById('agentKey').value
    };
    chatResult.textContent = '发送中…';
    var tools = document.getElementById('agentTools').checked ? 'auto' : 'off';
    rpc('agent.send', { sessionId: selectedSession.id, input: input, channel: channel, tools: tools }).then(function (result) {
      chatResult.textContent = '已启动 run：' + result.runId;
      document.getElementById('agentInput').value = '';
      loadInteractions().catch(function () {});
    }).catch(function (error) {
      chatResult.textContent = '发送失败：' + (error && error.message ? error.message : String(error));
    });
  });

  document.getElementById('agentStop').addEventListener('click', function () {
    if (!selectedSession) { showError(new Error('请先选择会话')); return; }
    rpc('agent.stop', { sessionId: selectedSession.id }).then(function (result) {
      chatResult.textContent = result.stopped ? ('已请求停止：' + result.runId) : '当前会话没有运行中的任务';
    }).catch(showError);
  });
})();
</script>
</body>
</html>`
