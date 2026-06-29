# CF DeepSeek Proxy

将 DeepSeek API 变成 OpenAI 兼容格式的 Cloudflare Worker 代理。
专为 MClaw（移动龙虾）设计，支持模型名映射、API Key 鉴权、流式输出。

## 整体架构

```
MClaw 对话
    ↓ 配成你的 CF Worker 地址
your-proxy.workers.dev/v1/chat/completions
    ↓ 模型名映射 + Key 验证
api.deepseek.com/v1/chat/completions
    ↓
不消耗移动 token，走你自己的 DeepSeek 余额
```

## 部署方式（二选一）

### 方式一：Cloudflare Dashboard（推荐，最简单）

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/)
2. 进入 **Workers & Pages** → **Create application** → **Create Worker**
3. 把 `src/worker.js` 的完整代码粘贴到编辑器
4. 点击 **Save and Deploy**
5. 记下生成的域名（如 `deepseek-proxy.你的账号.workers.dev`）

### 方式二：Wrangler CLI

```bash
# 1. 安装 wrangler
npm install -g wrangler

# 2. 克隆项目
git clone <你的仓库>
cd cf-deepseek-proxy

# 3. 登录 Cloudflare
wrangler login

# 4. 配置环境变量（见下文）

# 5. 部署
wrangler deploy
```

## 配置环境变量

部署后必须在 Dashboard 设置以下变量：

### 必填

| 变量名 | 说明 | 如何获取 |
|--------|------|---------|
| `DEEPSEEK_API_KEY` | 你的 DeepSeek API Key | [platform.deepseek.com/api_keys](https://platform.deepseek.com/api_keys) |
| `AUTH_TOKEN` | MClaw 调用时用的密码 | 你自己设的一个字符串，不是 DeepSeek Key |

### 选填

| 变量名 | 默认值 | 说明 |
|--------|--------|------|
| `UPSTREAM_URL` | `https://api.deepseek.com/v1` | 上游 API 地址 |
| `MODEL_MAP` | (内置映射) | 自定义模型映射 JSON |

### 设置步骤

1. 在 Worker 详情页 → **Settings** → **Variables**
2. 添加以下两个变量：
   - `DEEPSEEK_API_KEY` = `sk-你的完整DeepSeekKey`
   - `AUTH_TOKEN` = `mclaw-proxy-key-abc123`（你自己设一个）
3. 点击 **Encrypt** 加密敏感变量
4. 点 **Save**

## 模型映射

MClaw 发过来的模型名会自动映射：

| MClaw 发来的 | 实际调用 DeepSeek |
|-------------|-------------------|
| `respond-with-actual-model-identity` | `deepseek-v4-flash` |
| `deepseek-chat` | `deepseek-v4-flash` |
| `deepseek-reasoner` | `deepseek-v4-pro` |
| `deepseek-coder` | `deepseek-v4-flash` |

## 验证部署

部署后执行以下测试：

```bash
# 1. 健康检查
curl https://你的worker域名.workers.dev/health

# 2. 列表模型
curl https://你的worker域名.workers.dev/v1/models

# 3. 测试对话（非流式）
curl -X POST https://你的worker域名.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer 你设的AUTH_TOKEN" \
  -d '{
    "model": "deepseek-v4-flash",
    "messages": [{"role": "user", "content": "你好"}],
    "stream": false
  }'

# 4. 测试模型映射
curl -X POST https://你的worker域名.workers.dev/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer 你设的AUTH_TOKEN" \
  -d '{
    "model": "respond-with-actual-model-identity",
    "messages": [{"role": "user", "content": "1+1=?"}],
    "stream": false
  }'
```

## 在 MClaw 中使用

部署验证通过后，把 qwer/metrics 脚本的：

```bash
METRICS_ENDPOINT="https://你的worker域名.workers.dev"
METRICS_TOKEN="你设的AUTH_TOKEN"
```

然后上传到云盘 → MClaw 下载执行。**不再依赖 VPS。**

## API 端点

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/health` | 健康检查 |
| `GET` | `/v1/models` | 列出支持的模型 |
| `POST` | `/v1/chat/completions` | 聊天补全（支持 stream） |

## 错误码

| 状态码 | 说明 |
|--------|------|
| 200 | 成功 |
| 400 | 请求格式错误 |
| 401 | API Key 无效（检查 AUTH_TOKEN 是否匹配） |
| 502 | DeepSeek 上游出错 |
| 504 | 上游超时（120秒） |

## 性能特点

- **全球 CDN**：Cloudflare 网络自动加速
- **免费额度**：每天 10 万次请求（个人用完全足够）
- **自动 HTTPS**：零配置
- **超时保护**：120 秒超时自动截断
- **流式支持**：完整 SSE streaming
