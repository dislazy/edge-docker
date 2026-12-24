import { createClient } from "@edgeone/makers-pg";

const COOKIE_NAME = "auth_token";
const USERS_TABLE = "docker_users";
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;
const COOKIE_EXPIRATION = 30 * 60;
const HISTORY_TABLE = "docker_sync_history";

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  if (url.pathname === "/healthy") {
    return jsonResponse({ code: 0, message: "success ok" });
  }

  if (url.pathname === "/login") {
    if (request.method === "GET") {
      return htmlResponse(renderLoginPage());
    }
    if (request.method === "POST") {
      return handleLoginPost(request, env);
    }
    return methodNotAllowed();
  }

  // GitHub Action 回调：用独立 token 鉴权，不走登录 session
  if (url.pathname === "/sync-result") {
    if (request.method !== "POST") {
      return methodNotAllowed();
    }
    return handleSyncResultPost(request, env);
  }

  const authenticated = await hasValidSession(request, env);
  if (!authenticated) {
    const loginUrl = new URL(request.url);
    loginUrl.pathname = "/login";
    return redirectResponse(loginUrl.toString());
  }

  if (url.pathname === "/sync") {
    if (request.method !== "POST") {
      return methodNotAllowed();
    }
    return handleSyncPost(request, env);
  }

  if (url.pathname === "/logout") {
    return new Response(null, {
      status: 302,
      headers: {
        "Set-Cookie": `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,
        Location: "/login",
      },
    });
  }

  if (url.pathname === "/history") {
    if (request.method === "GET") {
      return handleHistoryGet(env);
    }
    if (request.method === "DELETE") {
      return handleHistoryDelete(request, env);
    }
    return methodNotAllowed();
  }

  if (url.pathname === "/history-page") {
    if (request.method !== "GET") {
      return methodNotAllowed();
    }
    return handleHistoryPage(env);
  }

  if (request.method === "GET" && (url.pathname === "/" || url.pathname === "")) {
    return handleMainPage(env);
  }

  return new Response("Not Found", { status: 404 });
}

async function handleLoginPost(request, env) {
  const formData = await request.formData();
  const username = String(formData.get("username") || "").trim();
  const inputPassword = String(formData.get("password") || "");

  if (!username || !inputPassword) {
    return htmlResponse(renderLoginErrorPage(), 401);
  }

  // 签名密钥必须显式配置，否则拒绝签发会话（避免用可猜测的固定串签名）
  if (!getSessionSecret(env)) {
    console.error("[login] SESSION_SECRET / PASSWORD not configured");
    return new Response("SESSION_SECRET is not configured", { status: 500 });
  }

  // 应急万能密码：PASSWORD 环境变量可用任意用户名登录，不受锁定影响
  const fallbackPassword = getRequiredEnv(env, "PASSWORD");
  if (fallbackPassword && timingSafeEqual(inputPassword, fallbackPassword)) {
    return loginSuccessResponse(env);
  }

  // 用户表验证：用户名 + PBKDF2 哈希密码 + 失败锁定（锁定列缺失时自动降级）
  let db;
  let row;
  let hasLockColumns = true;
  try {
    db = getDb(env);
    let { data, error } = await db
      .from(USERS_TABLE)
      .select("username, password_hash, failed_attempts, locked_until")
      .eq("username", username)
      .maybeSingle();
    if (error && error.code === "42703") {
      // 未执行 init_users.sql 升级：退回基础列，登录仍可用，仅无锁定保护
      hasLockColumns = false;
      ({ data, error } = await db
        .from(USERS_TABLE)
        .select("username, password_hash")
        .eq("username", username)
        .maybeSingle());
    }
    if (error) {
      throw new Error(`query failed: ${error.code || ""} ${error.message || ""}`);
    }
    row = data;
  } catch (error) {
    console.error("[login] user lookup failed:", error.message || error);
    return htmlResponse(renderLoginErrorPage(), 401);
  }

  if (!row) {
    return htmlResponse(renderLoginErrorPage(), 401);
  }

  // 锁定期内直接拒绝（正确密码也不放行）
  if (row.locked_until && new Date(row.locked_until).getTime() > Date.now()) {
    return htmlResponse(renderLoginErrorPage("尝试次数过多，账号已临时锁定，请稍后再试。"), 401);
  }

  const passwordOk = await verifyPasswordHash(inputPassword, row.password_hash);
  if (passwordOk) {
    // 登录成功：清零失败计数与锁定（列存在时）
    if (hasLockColumns) {
      try {
        const { error } = await db
          .from(USERS_TABLE)
          .update({ failed_attempts: 0, locked_until: null })
          .eq("username", username);
        if (error) {
          console.error("[login] reset attempts failed:", error.message || error);
        }
      } catch (error) {
        console.error("[login] reset attempts failed:", error.message || error);
      }
    }
    return loginSuccessResponse(env);
  }

  // 登录失败：递增计数，达阈值则锁定（列存在时）
  if (hasLockColumns) {
    const attempts = (Number(row.failed_attempts) || 0) + 1;
    const patch = attempts >= MAX_FAILED_ATTEMPTS
      ? { failed_attempts: 0, locked_until: new Date(Date.now() + LOCK_MINUTES * 60 * 1000).toISOString() }
      : { failed_attempts: attempts };
    try {
      const { error } = await db.from(USERS_TABLE).update(patch).eq("username", username);
      if (error) {
        console.error("[login] record failure failed:", error.message || error);
      }
    } catch (error) {
      console.error("[login] record failure failed:", error.message || error);
    }
  }

  return htmlResponse(renderLoginErrorPage(), 401);
}

function loginSuccessResponse(env) {
  return createSessionToken(env).then((token) =>
    new Response("Login Successful", {
      status: 302,
      headers: {
        "Set-Cookie": `${COOKIE_NAME}=${token}; Path=/; Max-Age=${COOKIE_EXPIRATION}; HttpOnly; Secure; SameSite=Strict`,
        Location: "/",
      },
    }),
  );
}

async function handleSyncPost(request, env) {
  const githubToken = getRequiredEnv(env, "GITHUB_TOKEN");
  const repoOwner = getRequiredEnv(env, "REPO_OWNER");
  const repoName = getRequiredEnv(env, "REPO_NAME");

  if (!githubToken || !repoOwner || !repoName) {
    return jsonResponse(
      { message: "GITHUB_TOKEN, REPO_OWNER, or REPO_NAME is not configured" },
      500,
    );
  }

  let payload;
  try {
    payload = await request.json();
  } catch (_error) {
    return jsonResponse({ message: "Invalid JSON request body" }, 400);
  }

  const images = Array.isArray(payload.images) ? payload.images : [];
  if (!images.length || images.length > 10 || images.some((item) => !item || !item.source || !item.target)) {
    return jsonResponse({ message: "请填写完整的镜像信息（单次最多 10 条）" }, 400);
  }

  const normalizedImages = images.map((item) => ({
    source: String(item.source).trim(),
    target: String(item.target).trim(),
    region: String(item.region || "shanghai").trim(),
    namespace: String(item.namespace || "mirco_service").trim(),
    platform: String(item.platform || "linux/amd64").trim(),
    freeDisk: item.freeDisk === true,
  }));

  // 白名单校验：这些字段会进入 GitHub Actions 的 shell 命令，必须严格限制字符
  for (const image of normalizedImages) {
    const invalid = validateSyncImage(image);
    if (invalid) {
      return jsonResponse({ message: invalid }, 400);
    }
  }

  // 先落库拿到记录 id（并清空上一轮状态），随 dispatch 传给 workflow，回调按 id 精确回写
  let historySaved = true;
  let historyError = "";
  try {
    const ids = await saveHistoryItems(env, normalizedImages);
    normalizedImages.forEach((image, index) => {
      if (ids[index]) {
        image.historyId = ids[index];
      }
    });
  } catch (error) {
    console.warn("Save sync history failed:", error);
    historySaved = false;
    historyError = error.message;
  }

  const response = await fetch(
    `https://api.github.com/repos/${repoOwner}/${repoName}/dispatches`,
    {
      method: "POST",
      headers: {
        Accept: "application/vnd.github.v3+json",
        Authorization: `Bearer ${githubToken}`,
        "Content-Type": "application/json",
        "User-Agent": "edgeone-docker-sync",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({
        event_type: "sync_docker",
        client_payload: {
          images: normalizedImages,
          message: "github action sync",
        },
      }),
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    return jsonResponse(
      {
        message: `HTTP error ${response.status}: ${extractGithubMessage(errorText) || response.statusText}`,
      },
      response.status,
    );
  }

  const pullCommands = normalizedImages.map(
    (image) =>
      `docker pull registry.cn-${image.region}.aliyuncs.com/${image.namespace}/${image.target}`,
  );

  return jsonResponse({ message: "sync request sent", pullCommands, historySaved, historyError });
}

// GitHub Action 同步结果回调：按 source 定位记录并写入状态
async function handleSyncResultPost(request, env) {
  const callbackToken = getRequiredEnv(env, "SYNC_CALLBACK_TOKEN");
  if (!callbackToken) {
    return jsonResponse({ message: "SYNC_CALLBACK_TOKEN is not configured" }, 500);
  }

  const authHeader = request.headers.get("Authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!timingSafeEqual(bearer, callbackToken)) {
    return jsonResponse({ message: "Unauthorized" }, 401);
  }

  let payload;
  try {
    payload = await request.json();
  } catch (_error) {
    return jsonResponse({ message: "Invalid JSON request body" }, 400);
  }

  const source = String(payload.source || "").trim();
  const status = payload.status === "success" ? "success" : "failed";
  const syncMessage = String(payload.message || "").slice(0, 1000);
  const historyId = Number(payload.historyId);
  const key = stripImageTag(source);
  if (!key && !Number.isInteger(historyId)) {
    return jsonResponse({ message: "source or historyId is required" }, 400);
  }

  // 优先按 dispatch 时携带的记录 id 精确定位；无 id（旧 workflow）退回按 key
  const db = getDb(env);
  const updatedAt = new Date().toISOString();
  let query = db
    .from(HISTORY_TABLE)
    .update({
      sync_status: status,
      sync_message: syncMessage,
      synced_at: updatedAt,
    });
  query = Number.isInteger(historyId) && historyId > 0
    ? query.eq("id", historyId)
    : query.eq("key", key);
  const { data, error } = await query.select("key");

  if (error) {
    return jsonResponse({ message: `update sync result failed: ${error.message}` }, 500);
  }

  if ((!Array.isArray(data) || data.length === 0) && key) {
    const { error: insertError } = await db.from(HISTORY_TABLE).insert({
      key,
      source,
      target_name: getImageNameWithTag(source),
      sync_status: status,
      sync_message: syncMessage,
      synced_at: updatedAt,
      updated_at: updatedAt,
    });
    if (insertError) {
      return jsonResponse({ message: `insert sync result failed: ${insertError.message}` }, 500);
    }
  }

  return jsonResponse({ code: 0, message: "ok", key, historyId: Number.isInteger(historyId) ? historyId : null, status });
}

async function handleHistoryGet(env) {
  return jsonResponse({ items: await loadHistoryItems(env) });
}

async function handleHistoryDelete(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch (_error) {
    return jsonResponse({ message: "Invalid JSON request body" }, 400);
  }

  const key = String(payload.key || "").trim();
  if (!key || key.length > 255) {
    return jsonResponse({ message: "key is required" }, 400);
  }

  const db = getDb(env);
  const { data, error } = await db.from(HISTORY_TABLE).delete().eq("key", key).select("key");
  if (error) {
    return jsonResponse({ message: `delete history failed: ${error.message}` }, 500);
  }
  return jsonResponse({ code: 0, message: "ok", deleted: Array.isArray(data) ? data.length : 0 });
}

async function handleHistoryPage(env) {
  const items = await loadHistoryItems(env);
  const rows = items.map((item) => {
    const target = `registry.cn-${escapeHtml(item.region || "shanghai")}.aliyuncs.com/${escapeHtml(item.namespace || "mirco_service")}/${escapeHtml(item.targetName)}`;
    const status = item.syncStatus;
    const statusBadge = status === "success"
      ? `<span class="px-2 py-1 rounded text-xs font-bold bg-green-100 text-green-700" title="${escapeHtml(item.syncMessage || "")}">同步成功</span>`
      : status === "failed"
        ? `<span class="px-2 py-1 rounded text-xs font-bold bg-red-100 text-red-700" title="${escapeHtml(item.syncMessage || "")}">同步失败</span>`
        : `<span class="px-2 py-1 rounded text-xs font-bold bg-gray-100 text-gray-500">待同步</span>`;
    return `
      <tr class="border-b border-gray-200 history-row" data-search="${escapeHtml((item.key + " " + item.source + " " + target).toLowerCase())}">
        <td class="px-4 py-3 align-top text-gray-600">${escapeHtml(item.key)}</td>
        <td class="px-4 py-3 align-top font-mono text-sm text-gray-800 break-all">${escapeHtml(item.source)}</td>
        <td class="px-4 py-3 align-top font-mono text-sm text-gray-800 break-all">${target}</td>
        <td class="px-4 py-3 align-top text-sm text-gray-600 whitespace-nowrap">${escapeHtml(item.platform || "linux/amd64")}</td>
        <td class="px-4 py-3 align-top text-sm whitespace-nowrap">${statusBadge}</td>
        <td class="px-4 py-3 align-top text-sm text-gray-500 whitespace-nowrap">${formatHistoryTime(item.syncedAt || item.updatedAt)}</td>
        <td class="px-4 py-3 align-top text-sm whitespace-nowrap"><button type="button" class="text-red-500 hover:text-red-700 delete-btn" data-key="${escapeHtml(item.key)}">删除</button></td>
      </tr>`;
  }).join("");

  const html = `<!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>Docker Sync History</title>
      <link rel="stylesheet" href="/tailwind.min.css">
    </head>
    <body class="min-h-screen bg-gradient-to-r from-pink-100 to-blue-100 p-4">
      <main class="max-w-6xl mx-auto bg-white shadow-lg rounded-lg p-6">
        <div class="flex items-center justify-between gap-4 mb-6">
          <div>
            <h1 class="text-2xl font-bold text-gray-800">Docker 镜像历史</h1>
            <p class="text-sm text-gray-500 mt-1">共 ${items.length} 条，按更新时间倒序展示</p>
          </div>
          <div class="flex items-center gap-2">
            <a href="/" class="bg-blue-400 hover:bg-blue-500 text-white font-bold py-2 px-4 rounded-lg transition duration-300">返回同步页</a>
            <a href="/logout" class="bg-gray-300 hover:bg-gray-400 text-gray-700 font-bold py-2 px-4 rounded-lg transition duration-300">退出登录</a>
          </div>
        </div>
        <div class="mb-4">
          <input id="search" type="text" placeholder="搜索镜像名称…" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400">
        </div>
        <div class="overflow-x-auto border border-gray-200 rounded-lg">
          <table class="min-w-full bg-white">
            <thead class="bg-gray-100">
              <tr>
                <th class="px-4 py-3 text-left text-sm font-bold text-gray-700">镜像</th>
                <th class="px-4 py-3 text-left text-sm font-bold text-gray-700">Source</th>
                <th class="px-4 py-3 text-left text-sm font-bold text-gray-700">Target</th>
                <th class="px-4 py-3 text-left text-sm font-bold text-gray-700">平台</th>
                <th class="px-4 py-3 text-left text-sm font-bold text-gray-700">状态</th>
                <th class="px-4 py-3 text-left text-sm font-bold text-gray-700">同步时间</th>
                <th class="px-4 py-3 text-left text-sm font-bold text-gray-700">操作</th>
              </tr>
            </thead>
            <tbody>
              ${rows || `<tr><td colspan="7" class="px-4 py-8 text-center text-gray-500">暂无历史记录</td></tr>`}
            </tbody>
          </table>
        </div>
      </main>
      <script>
        document.getElementById('search').addEventListener('input', function () {
          const q = this.value.trim().toLowerCase();
          document.querySelectorAll('.history-row').forEach(function (row) {
            row.style.display = !q || row.dataset.search.includes(q) ? '' : 'none';
          });
        });
        document.querySelectorAll('.delete-btn').forEach(function (btn) {
          btn.addEventListener('click', async function () {
            const key = btn.dataset.key;
            if (!confirm('确认删除 ' + key + ' 的历史记录？')) {
              return;
            }
            btn.disabled = true;
            try {
              const response = await fetch('/history', {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ key: key })
              });
              if (!response.ok) {
                const result = await response.json();
                throw new Error(result.message || response.statusText);
              }
              btn.closest('tr').remove();
            } catch (error) {
              alert('删除失败：' + error.message);
              btn.disabled = false;
            }
          });
        });
      <\/script>
    </body>
    </html>`;

  return htmlResponse(html);
}

async function handleMainPage(env) {
  try {
    const defaultRegistry = env.ALIYUN_REGISTRY || "registry.cn-shanghai.aliyuncs.com";
    const defaultNamespace = env.ALIYUN_NAME_SPACE || "mirco_service";
    const defaultRegion = parseRegion(defaultRegistry) || "shanghai";

    const appTemplate = `
      <div class="min-h-screen bg-gradient-to-r from-pink-100 to-blue-100 flex items-center justify-center p-4">
        <div class="bg-white shadow-lg rounded-lg p-8 max-w-xl w-full">
          <div class="flex items-center justify-between gap-4 mb-6">
            <h1 class="text-3xl font-bold text-gray-800">Docker 镜像同步</h1>
            <div class="flex items-center gap-3">
              <a href="/history-page" class="text-sm text-blue-600 hover:text-blue-800">查看历史</a>
              <a href="/logout" class="text-sm text-gray-500 hover:text-gray-700">退出登录</a>
            </div>
          </div>
          <div class="border border-gray-200 rounded-lg p-6 mb-6 bg-white shadow-sm">
            <div class="mb-4">
              <label class="block text-gray-700 text-sm font-bold mb-2">已同步镜像:</label>
              <select v-model="selectedHistoryKey" @change="applyHistory" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400">
                <option value="">手动输入新镜像</option>
                <option v-for="item in historyItems" :key="item.key" :value="item.key">
                  {{ item.key }}
                </option>
              </select>
            </div>
            <div class="mb-4">
              <label class="block text-gray-700 text-sm font-bold mb-2">来源镜像（例：vaultwarden/server:1.26.0）:</label>
              <input type="text" v-model.trim="image.source" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400">
            </div>
            <div class="mb-4">
              <label class="block text-gray-700 text-sm font-bold mb-2">目标镜像（例：bitwarden:1.26.0）:</label>
              <input type="text" v-model.trim="image.target" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400">
            </div>
            <div class="mb-4">
              <label class="block text-gray-700 text-sm font-bold mb-2">地域:</label>
              <input type="text" v-model.trim="image.region" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400">
            </div>
            <div class="mb-4">
              <label class="block text-gray-700 text-sm font-bold mb-2">命名空间:</label>
              <input type="text" v-model.trim="image.namespace" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400">
            </div>
            <div class="mb-4">
              <label class="block text-gray-700 text-sm font-bold mb-2">平台架构:</label>
              <select v-model="image.platform" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400">
                <option value="linux/amd64">linux/amd64（默认）</option>
                <option value="linux/arm64">linux/arm64</option>
              </select>
            </div>
            <div class="mb-4 flex items-center">
              <input type="checkbox" v-model="image.freeDisk" id="freeDisk" class="mr-2 h-4 w-4">
              <label for="freeDisk" class="text-gray-700 text-sm">镜像较大，同步前先清理磁盘空间（默认不勾选）</label>
            </div>
          </div>
          <div>
            <button @click="syncImage" type="button" class="w-full bg-green-400 hover:bg-green-500 text-white font-bold py-2 px-4 rounded-lg transition duration-300" :disabled="loading">
              {{ loading ? '同步中...' : '同步镜像' }}
            </button>
          </div>
          <div v-if="message" class="mt-6 p-4 rounded-lg" :class="messageClass">
            <p class="text-left overflow-auto text-gray-800 whitespace-pre-line">{{ message }}</p>
            <p v-if="syncStatusText" class="mt-3 text-sm font-bold text-gray-700 whitespace-pre-line">{{ syncStatusText }}</p>
          </div>
        </div>
      </div>
    `;

    const html = `<!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Docker Image Sync</title>
        <link rel="stylesheet" href="/tailwind.min.css">
      </head>
      <body class="bg-gray-50">
        <div id="app"></div>
        <script src="/vue.global.prod.js"><\/script>
        <script>
          const { createApp } = Vue;

          const App = {
            data() {
              return {
                image: {
                  source: 'vaultwarden/server:1.26.0',
                  target: 'bitwarden:1.26.0',
                  region: ${JSON.stringify(defaultRegion)},
                  namespace: ${JSON.stringify(defaultNamespace)},
                  platform: 'linux/amd64',
                  freeDisk: false
                },
                historyItems: [],
                selectedHistoryKey: '',
                loading: false,
                message: null,
                messageClass: null,
                syncStatusText: null,
                pollTimer: null
              };
            },
            mounted() {
              this.loadHistory();
            },
            beforeUnmount() {
              this.stopPolling();
            },
            methods: {
              async loadHistory() {
                try {
                  const response = await fetch('/history');
                  const result = await response.json();
                  if (response.ok && Array.isArray(result.items)) {
                    this.historyItems = result.items;
                    return;
                  }
                } catch (error) {
                  console.warn('Load history failed:', error);
                }
                this.historyItems = [];
              },
              applyHistory() {
                const item = this.historyItems.find(history => history.key === this.selectedHistoryKey);
                if (!item) {
                  return;
                }
                this.image = {
                  ...this.image,
                  source: item.source,
                  target: item.targetName,
                  region: item.region || ${JSON.stringify(defaultRegion)},
                  namespace: item.namespace || ${JSON.stringify(defaultNamespace)},
                  platform: item.platform || 'linux/amd64'
                };
              },
              syncTargetFromSource() {
                const sourceParts = this.parseImageName(this.image.source);
                if (!sourceParts.name || !sourceParts.tag) {
                  return;
                }

                const targetParts = this.parseImageName(this.image.target);
                const shouldKeepMappedName = this.selectedHistoryKey && this.selectedHistoryKey === sourceParts.repository;
                const targetName = shouldKeepMappedName && targetParts.name ? targetParts.name : sourceParts.name;
                this.image.target = \`\${targetName}:\${sourceParts.tag}\`;
              },
              parseImageName(value) {
                const image = String(value || '').split('@')[0].trim();
                const slashIndex = image.lastIndexOf('/');
                const colonIndex = image.lastIndexOf(':');
                const hasTag = colonIndex > slashIndex;
                const repository = hasTag ? image.slice(0, colonIndex) : image;
                return {
                  repository,
                  name: repository.slice(repository.lastIndexOf('/') + 1),
                  tag: hasTag ? image.slice(colonIndex + 1) : ''
                };
              },
              async syncImage() {
                if (!this.image.source || !this.image.target || !this.image.region || !this.image.namespace) {
                  this.message = '请填写完整的镜像信息';
                  this.messageClass = 'bg-red-100 text-red-600';
                  return;
                }

                this.loading = true;
                this.message = null;

                try {
                  const response = await fetch('/sync', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ images: [this.image] })
                  });

                  const result = await response.json();
                  if (!response.ok) {
                    throw new Error(result.message || response.statusText);
                  }

                  const now = new Date();
                  const formattedTime =
                    \`\${now.getFullYear()}-\${(now.getMonth() + 1).toString().padStart(2, '0')}-\${now.getDate().toString().padStart(2, '0')} \${now.getHours().toString().padStart(2, '0')}:\${now.getMinutes().toString().padStart(2, '0')}:\${now.getSeconds().toString().padStart(2, '0')}\`;

                  this.message =
                    \`同步请求已发送，时间：\${formattedTime}\\n稍等30S~60S后，请执行以下拉取命令：\\n\\n\${result.pullCommands.join('\\n\\n')}\\n\`;
                  if (result.historySaved === false && result.historyError) {
                    this.message += \`\\n历史保存失败：\${result.historyError}\\n\`;
                  }
                  this.messageClass = 'bg-green-100 text-green-600';
                  await this.loadHistory();
                  const sourceParts = this.parseImageName(this.image.source);
                  this.selectedHistoryKey = sourceParts.repository;
                  this.startPolling(sourceParts.repository);
                } catch (error) {
                  this.message = \`同步请求失败：\${error.message}\`;
                  this.messageClass = 'bg-red-100 text-red-600';
                } finally {
                  this.loading = false;
                }
              },
              stopPolling() {
                if (this.pollTimer) {
                  clearInterval(this.pollTimer);
                  this.pollTimer = null;
                }
              },
              startPolling(key) {
                this.stopPolling();
                let ticks = 0;
                const tick = async () => {
                  ticks += 1;
                  // 最多轮询 10 分钟（每 5 秒一次）
                  if (ticks > 120) {
                    this.stopPolling();
                    this.syncStatusText = '⚠️ 未收到同步结果回调（请检查 GitHub Secrets 的 SYNC_CALLBACK_URL / SYNC_CALLBACK_TOKEN），可到历史页或 GitHub Actions 查看';
                    return;
                  }
                  this.syncStatusText = '同步中…已等待 ' + (ticks * 5) + ' 秒（自动刷新）';
                  await this.loadHistory();
                  const item = this.historyItems.find(h => h.key === key);
                  // 提交时服务端已清空旧状态，出现状态即本轮回调结果
                  if (!item || !item.syncStatus) {
                    return;
                  }
                  this.stopPolling();
                  if (item.syncStatus === 'success') {
                    this.syncStatusText = '✅ 同步成功，可执行上方拉取命令';
                  } else {
                    this.syncStatusText = '❌ 同步失败' + (item.syncMessage ? '：' + item.syncMessage : '，详情见历史页');
                  }
                };
                this.pollTimer = setInterval(tick, 5000);
                tick();
              }
            },
            watch: {
              'image.source'() {
                this.syncTargetFromSource();
              }
            },
            template: \`${appTemplate}\`
          };

          createApp(App).mount('#app');
        <\/script>
      </body>
      </html>`;

    return htmlResponse(html);
  } catch (error) {
    return new Response(`Error: ${error.message}`, { status: 500 });
  }
}

function renderLoginPage() {
  return `<!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>登录</title>
      <link rel="stylesheet" href="/tailwind.min.css">
    </head>
    <body class="min-h-screen bg-gradient-to-r from-pink-100 to-blue-100 flex items-center justify-center p-4">
      <div class="bg-white shadow-lg rounded-lg p-8 max-w-xl w-full">
        <h1 class="text-3xl font-bold text-center text-gray-800 mb-6">登录</h1>
        <form method="POST" class="space-y-4">
          <div>
            <input type="text" name="username" id="username" placeholder="请输入用户名" required autocomplete="username" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400">
          </div>
          <div>
            <input type="password" name="password" id="password" placeholder="请输入密码" required autocomplete="current-password" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-400">
          </div>
          <div>
            <button type="submit" class="w-full bg-blue-400 hover:bg-blue-500 text-white font-bold py-2 px-4 rounded-lg transition duration-300">登录</button>
          </div>
        </form>
      </div>
    </body>
    </html>`;
}

function renderLoginErrorPage(message = "用户名或密码不正确，请返回登录页重新输入。") {
  return `<!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>登录失败</title>
      <link rel="stylesheet" href="/tailwind.min.css">
    </head>
    <body class="min-h-screen bg-gradient-to-r from-pink-100 to-blue-100 flex items-center justify-center p-4">
      <div class="bg-white shadow-lg rounded-lg p-8 max-w-xl w-full">
        <h1 class="text-3xl font-bold text-center text-gray-800 mb-6">登录失败</h1>
        <p class="text-center text-gray-600 mb-6">${escapeHtml(message)}</p>
        <div class="text-center">
          <a href="/login" class="block w-full bg-blue-400 hover:bg-blue-500 text-white font-bold py-2 px-4 rounded-lg transition duration-300 text-center">返回登录页</a>
        </div>
      </div>
    </body>
    </html>`;
}

async function hasValidSession(request, env) {
  const token = getCookie(request, COOKIE_NAME);
  if (!token) {
    return false;
  }

  const [expiresAt, signature] = token.split(".");
  if (!expiresAt || !signature || Number(expiresAt) <= Math.floor(Date.now() / 1000)) {
    return false;
  }

  const expectedSignature = await signSessionValue(expiresAt, env);
  return timingSafeEqual(signature, expectedSignature);
}

async function createSessionToken(env) {
  const expiresAt = String(Math.floor(Date.now() / 1000) + COOKIE_EXPIRATION);
  const signature = await signSessionValue(expiresAt, env);
  return `${expiresAt}.${signature}`;
}

function getSessionSecret(env) {
  return getRequiredEnv(env, "SESSION_SECRET") || getRequiredEnv(env, "PASSWORD");
}

async function signSessionValue(value, env) {
  const secret = getSessionSecret(env);
  if (!secret) {
    throw new Error("SESSION_SECRET is not configured");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return bytesToBase64Url(new Uint8Array(signature));
}

// 密码哈希格式：pbkdf2$<iterations>$<salt_b64url>$<hash_b64url>
async function verifyPasswordHash(inputPassword, storedHash) {
  const parts = String(storedHash).split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") {
    return false;
  }

  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations <= 0) {
    return false;
  }

  let salt;
  try {
    salt = base64UrlToBytes(parts[2]);
  } catch (_error) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(inputPassword),
    { name: "PBKDF2" },
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256,
  );
  const computed = bytesToBase64Url(new Uint8Array(bits));
  return timingSafeEqual(computed, parts[3]);
}

function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function getCookie(request, name) {
  const cookieString = request.headers.get("Cookie");
  if (!cookieString) {
    return null;
  }

  const cookies = cookieString.split(";");
  for (const cookie of cookies) {
    const [key, ...valueParts] = cookie.trim().split("=");
    if (key === name) {
      return valueParts.join("=");
    }
  }
  return null;
}

function getRequiredEnv(env, key) {
  return env && typeof env[key] === "string" && env[key] ? env[key] : "";
}

// 镜像引用：仓库路径[:tag][@sha256:digest]，禁止空格与 shell 元字符
const IMAGE_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._\/-]*(:[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127})?(@sha256:[a-f0-9]{64})?$/;
const TARGET_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*(:[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127})?$/;
const REGION_RE = /^[a-z0-9-]{1,32}$/;
const NAMESPACE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PLATFORM_WHITELIST = new Set(["linux/amd64", "linux/arm64"]);

function validateSyncImage(image) {
  if (!IMAGE_REF_RE.test(image.source) || image.source.length > 255) {
    return `源镜像格式不合法: ${image.source.slice(0, 80)}`;
  }
  if (!TARGET_REF_RE.test(image.target) || image.target.length > 200) {
    return `目标镜像格式不合法: ${image.target.slice(0, 80)}`;
  }
  if (!REGION_RE.test(image.region)) {
    return `地域格式不合法: ${image.region.slice(0, 40)}`;
  }
  if (!NAMESPACE_RE.test(image.namespace)) {
    return `命名空间格式不合法: ${image.namespace.slice(0, 40)}`;
  }
  if (!PLATFORM_WHITELIST.has(image.platform)) {
    return `平台架构仅支持 linux/amd64 或 linux/arm64`;
  }
  return "";
}

function parseRegion(registry) {
  const match = String(registry).match(/^registry\.cn-([a-z0-9-]+)\.aliyuncs\.com$/);
  return match ? match[1] : "";
}


function getDb(env) {
  const url = getRequiredEnv(env, "EDGE_DOCKER_URL");
  const key = getRequiredEnv(env, "EDGE_DOCKER_SECRET_KEY");
  return createClient(url, key);
}

function rowToItem(row) {
  return {
    id: row.id,
    key: row.key,
    source: row.source,
    targetName: row.target_name,
    region: row.region,
    namespace: row.namespace,
    platform: row.platform || "linux/amd64",
    syncStatus: row.sync_status || "",
    syncMessage: row.sync_message || "",
    syncedAt: row.synced_at || "",
    updatedAt: row.updated_at,
  };
}


async function loadHistoryItems(env) {
  const db = getDb(env);
  const { data, error } = await db
    .from(HISTORY_TABLE)
    .select("id, key, source, target_name, region, namespace, platform, sync_status, sync_message, synced_at, updated_at")
    .order("updated_at", { ascending: false });

  if (error) {
    throw new Error(`load history failed: ${error.code || ""} ${error.message}`);
  }

  return Array.isArray(data) ? sortHistoryItems(data.map(rowToItem)) : [];
}

// 按 key 先 update（同时清空上一轮同步状态）、未命中再 insert。
// 返回与 images 等长的 id 数组（无效项为 null），随 dispatch 传给 workflow 供回调按 id 回写。
async function saveHistoryItems(env, images) {
  const db = getDb(env);
  const updatedAt = new Date().toISOString();
  const ids = [];

  for (const image of images) {
    const source = String(image.source || "").trim();
    const targetName = getImageNameWithTag(String(image.target || "").trim());
    const key = stripImageTag(source);
    if (!source || !targetName || !key) {
      ids.push(null);
      continue;
    }

    const fields = {
      source,
      target_name: targetName,
      region: image.region || "shanghai",
      namespace: image.namespace || "mirco_service",
      platform: image.platform || "linux/amd64",
      updated_at: updatedAt,
      // 新一轮同步开始：清空旧结果，前端轮询只认本轮回调
      sync_status: "",
      sync_message: "",
      synced_at: null,
    };

    const { data, error } = await db
      .from(HISTORY_TABLE)
      .update(fields)
      .eq("key", key)
      .select("id");
    if (error) {
      throw new Error(`save history failed: ${error.code || ""} ${error.message}`);
    }

    if (Array.isArray(data) && data.length > 0) {
      ids.push(data[0].id);
      continue;
    }

    const { data: inserted, error: insertError } = await db
      .from(HISTORY_TABLE)
      .insert({ key, ...fields })
      .select("id");
    if (insertError) {
      throw new Error(`save history failed: ${insertError.code || ""} ${insertError.message}`);
    }
    ids.push(Array.isArray(inserted) && inserted.length > 0 ? inserted[0].id : null);
  }

  return ids;
}

function sortHistoryItems(items) {
  return items
    .filter((item) => item && item.key && item.source && item.targetName)
    .sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));
}

function stripImageTag(image) {
  const withoutDigest = String(image).split("@")[0];
  const slashIndex = withoutDigest.lastIndexOf("/");
  const colonIndex = withoutDigest.lastIndexOf(":");
  if (colonIndex > slashIndex) {
    return withoutDigest.slice(0, colonIndex);
  }
  return withoutDigest;
}

function getImageNameWithTag(image) {
  const withoutDigest = String(image).split("@")[0];
  return withoutDigest.slice(withoutDigest.lastIndexOf("/") + 1);
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatHistoryTime(value) {
  if (!value) {
    return "";
  }
  return String(value).replace("T", " ").replace(".000Z", " UTC");
}

function extractGithubMessage(body) {
  try {
    return JSON.parse(body).message;
  } catch (_error) {
    return body;
  }
}

function bytesToBase64Url(bytes) {
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function timingSafeEqual(left, right) {
  if (left.length !== right.length) {
    return false;
  }

  let result = 0;
  for (let index = 0; index < left.length; index += 1) {
    result |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return result === 0;
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html;charset=UTF-8" },
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json;charset=UTF-8" },
  });
}

function methodNotAllowed() {
  return new Response("Method Not Allowed", { status: 405 });
}

function redirectResponse(location) {
  return new Response(null, {
    status: 302,
    headers: { Location: location },
  });
}
