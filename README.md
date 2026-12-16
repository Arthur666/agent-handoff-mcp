# Agent Handoff MCP

面向 **Gemini Web**、**Antigravity** 与 **Codex** 的轻量级、低 Token 消耗多智能体任务交接 MCP Server（基于 TypeScript、Express 与 `@modelcontextprotocol/sdk` Streamable HTTP）。

---

## 核心特性

- **双端点最小权限隔离**
  - **规划/验收端（`/mcp/gemini/<secret>`）**：暴露全部 **7 个工具**，用于拆解需求、创建结构化任务书、验收与取消/删除任务；采用高熵路径密钥（时间恒定比对）+ 上游云防火墙白名单保护。
  - **开发执行端（`/mcp/dev`）**：仅暴露 **4 个核心执行工具**（列表、读简报、认领锁、提交结果），强制 `Authorization: Bearer <token>` 鉴权，显著减少客户端上下文中的工具 Schema 占用。
- **Token 效率优先设计**
  - 内置严格的 Zod 字段长度护栏（如 `objective <= 600` 字符、`summary <= 1500` 字符、`contextNotes <= 2000` 字符）。
  - `list_tasks` 默认返回一行一条的极简摘要；`get_task_brief` 默认输出 `compact` 紧凑文本，按需才切 `json`。
- **轻量、零外部数据库依赖**
  - 本地 JSON 文件原子持久化（默认 `./data/tasks.json`），支持乐观锁版本号（`revision`）与任务认领锁（`claim_task`），防多 Agent 并发覆盖。
  - 低内存占用（常驻 RSS 约 35~40 MiB），非常适合 1 GiB 内存的低配云服务器长期运行。
- **双传输模式支持**
  - 默认运行无状态 **Streamable HTTP** 服务（`src/index.ts`），也内置本地 **stdio** 入口（`src/stdio.ts`）方便本地调试。

---

## 架构概览

```text
  [Web Gemini 规划/验收] ── HTTPS ──▶ /mcp/gemini/<secret> ──▶ 7 个完整管理工具
                                                │
  [Antigravity / Codex]  ── HTTPS ──▶ /mcp/dev (Bearer)    ──▶ 4 个核心执行工具
                                                │
                                      Nginx (TLS / 443)
                                                │
                                     127.0.0.1:3100 (Node)
                                                │
                                        ./data/tasks.json
```

### 任务状态流转

```text
draft / ready ──(claim_task)──▶ in_progress ──(submit_task_result)──▶ in_review
                                     │                                     │
                         (testsFailed+markBlocked)               ┌─────────┼─────────┐
                                     ▼                           ▼         ▼         ▼
                                  blocked                      done      ready    blocked
                                                              (approve) (rework)  (block)
（任意状态均可通过 cancel_or_delete_task 标记 cancelled 或永久删除）
```

---

## MCP 工具清单

| 工具名称 | 说明 | `/mcp/dev` | `/mcp/gemini` | 破坏性标记 |
| :--- | :--- | :---: | :---: | :---: |
| `list_tasks` | 返回一行一条的任务极简摘要（`dev` 端默认筛选 `ready`/`in_progress`） | ✅ | ✅ | 只读 |
| `get_task_brief` | 按任务 ID 获取结构化简报（默认 `compact` 文本，可选 `json`） | ✅ | ✅ | 只读 |
| `claim_task` | 认领并锁定任务，避免多个开发 Agent 并发编辑同一任务 | ✅ | ✅ | 否 |
| `submit_task_result` | 提交修改摘要、变更文件、验证命令与残余风险，流转至 `in_review`（或 `blocked`） | ✅ | ✅ | 否 |
| `create_task_spec` | 将规划讨论提炼为精简工程任务书（支持优先级 `P0`~`P3` 与验收标准） | ❌ | ✅ | 否 |
| `review_task` | 验收任务：`approve`（完成）、`request_changes`（退回 `ready`）或 `block` | ❌ | ✅ | 否 |
| `cancel_or_delete_task` | 取消任务或永久删除任务记录 | ❌ | ✅ | **是 (`destructiveHint: true`)** |

---

## 目录结构

```text
agent-handoff-mcp/
├── config/
│   └── server.config.json        # 服务监听、端点路径与容量限额配置
├── src/
│   ├── app.ts                    # Express 路由、鉴权守卫与 Streamable HTTP 接入
│   ├── config.ts                 # 配置与环境变量加载（Zod 校验）
│   ├── index.ts                  # HTTP 服务启动入口
│   ├── mcp-server.ts             # MCP 工具注册与双端点 Profile 隔离
│   ├── security.ts               # 时间恒定字符串比对与 Bearer Token 校验
│   ├── stdio.ts                  # 本地 stdio 模式入口
│   └── store.ts                  # JSON 原子存储、任务状态机与紧凑格式化
├── tests/
│   ├── http-mcp.integration.test.ts  # 端到端 HTTP + MCP 协议集成测试
│   ├── security.test.ts              # 鉴权与恒定时间比对单测
│   └── store.test.ts                 # 状态机、锁与长度护栏单测
├── .env.example                  # 环境变量模板（不含真实密钥）
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

---

## 快速开始

### 环境要求

- **Node.js `>= 20.11.0`**（已在 Node `22.x` / `24.x` / `26.x` 验证通过）
- `npm`

### 1. 安装依赖

```bash
git clone <YOUR_REPO_URL>
cd agent-handoff-mcp
npm ci
```

### 2. 配置环境变量

复制模板并生成高熵随机密钥：

```bash
cp .env.example .env
chmod 600 .env
```

编辑 `.env`（可用 `openssl rand -hex 32` 和 `openssl rand -hex 16` 生成）：

```dotenv
MCP_CONFIG_PATH=./config/server.config.json
MCP_DEV_TOKEN=<64位随机十六进制字符串>
MCP_GEMINI_PATH_SECRET=<32位随机十六进制字符串>
```

> **安全提示**：切勿将 `.env` 或 `./data/tasks.json` 提交到版本库。`.gitignore` 已默认忽略这些文件。

### 3. 本地校验、测试与运行

```bash
# TypeScript 静态类型检查
npm run check

# 运行全部单元测试与 HTTP-MCP 集成测试
npm test

# 编译至 dist/
npm run build

# 启动生产 HTTP 服务（默认监听 127.0.0.1:3100）
npm start

# 开发热运行模式
npm run dev

# 本地 stdio 模式（用于本地直连调试）
npm run start:stdio
```

服务启动后可在本机验证探活接口（生产环境建议由 Nginx 对外屏蔽 `/healthz`）：

```bash
curl -s http://127.0.0.1:3100/healthz
# {"ok":true,"service":"agent-handoff-mcp","tasksCount":0}
```

---

## 配置说明

默认配置文件为 `config/server.config.json`（可通过环境变量 `MCP_CONFIG_PATH` 覆盖）：

```json
{
  "host": "127.0.0.1",
  "port": 3100,
  "dataFile": "./data/tasks.json",
  "geminiEndpoint": {
    "path": "/mcp/gemini",
    "pathSecretEnv": "MCP_GEMINI_PATH_SECRET"
  },
  "devEndpoint": {
    "path": "/mcp/dev",
    "requireBearerAuth": true,
    "bearerTokenEnv": "MCP_DEV_TOKEN"
  },
  "limits": {
    "maxTasks": 500,
    "maxBodyBytes": 262144
  }
}
```

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `host` / `port` | `127.0.0.1` / `3100` | 仅监听本机回环，强制经反向代理对外提供 HTTPS |
| `dataFile` | `./data/tasks.json` | 任务持久化文件路径 |
| `geminiEndpoint.pathSecretEnv` | `MCP_GEMINI_PATH_SECRET` | 从该环境变量读取路径密钥；留空则不追加 `/:secret` |
| `devEndpoint.requireBearerAuth` | `true` | 是否对 `/mcp/dev` 强制启用 Bearer Token 校验 |
| `limits.maxTasks` | `500` | 最大留存任务数上限（范围 `10`~`10000`） |
| `limits.maxBodyBytes` | `262144`（256 KiB） | 单请求 JSON 体大小上限（范围 `4096`~`5242880`） |

---

## 生产部署参考（低配云服务器 + Nginx + systemd）

### 1. systemd 服务与低配内存护栏

适用于 1 GiB 内存小规格云主机，通过 V8 堆上限与 cgroup v2 资源护栏防止异常负载拖垮宿主机：

```ini
[Unit]
Description=Agent Handoff MCP Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=appuser
Group=appuser
WorkingDirectory=/opt/agent-handoff-mcp
Environment="NODE_OPTIONS=--max-old-space-size=128"
EnvironmentFile=/opt/agent-handoff-mcp/.env
ExecStart=/usr/bin/node /opt/agent-handoff-mcp/dist/index.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
MemoryHigh=160M
MemoryMax=220M
CPUQuota=50%
TasksMax=64
OOMScoreAdjust=300

[Install]
WantedBy=multi-user.target
```

### 2. Nginx 反向代理关键要点（兼容 Nginx 1.25+ / 1.30+）

- **关闭代理缓冲**（`proxy_buffering off;`）以支持 Streamable HTTP 长连接与流式响应。
- **对外屏蔽 `/healthz`**，仅允许本机探活。
- **对 `/mcp/gemini` 关闭 `access_log off;`**，避免 URL 中的路径密钥明文写入访问日志。
- 若 443 端口需与其他 TLS 服务共享，可在 `nginx.conf` 中使用四层 `stream` + `ssl_preread on;` 按 SNI 分流至 `127.0.0.1:8443`。

```nginx
server {
    listen 127.0.0.1:8443 ssl;
    http2 on;
    server_name mcp.example.com;

    ssl_certificate     /etc/nginx/ssl/mcp.example.com/fullchain.pem;
    ssl_certificate_key /etc/nginx/ssl/mcp.example.com/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;

    location = /healthz {
        return 404;
    }

    location = /favicon.ico {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_hide_header Cross-Origin-Resource-Policy;
        add_header Cross-Origin-Resource-Policy "cross-origin" always;
    }

    location = /icon.png {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_hide_header Cross-Origin-Resource-Policy;
        add_header Cross-Origin-Resource-Policy "cross-origin" always;
    }

    location ^~ /mcp/gemini {
        access_log off;

        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /mcp/ {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        return 404;
    }
}
```

### 3. Nginx 日志定期清理（`/etc/logrotate.d/nginx`）

```text
/var/log/nginx/*.log {
    daily
    maxsize 10M
    missingok
    rotate 7
    compress
    delaycompress
    notifempty
    create 0640 nginx adm
    sharedscripts
    postrotate
        if [ -f /run/nginx.pid ]; then
            kill -USR1 $(cat /run/nginx.pid)
        fi
    endscript
}
```

---

## 客户端接入示例（脱敏模板）

### Antigravity（`~/.gemini/antigravity/mcp_config.json`）

```json
{
  "mcpServers": {
    "agent-handoff": {
      "serverUrl": "https://mcp.example.com/mcp/dev",
      "headers": {
        "Authorization": "Bearer <YOUR_MCP_DEV_TOKEN>"
      }
    }
  }
}
```

### Codex CLI（`~/.codex/config.toml`）

```toml
[mcp_servers.agent_handoff]
url = "https://mcp.example.com/mcp/dev"
bearer_token_env_var = "MCP_DEV_TOKEN"
```

在本地 Shell 中导出 `export MCP_DEV_TOKEN="<YOUR_MCP_DEV_TOKEN>"` 即可免明文入库。

### Gemini Web（Developer Mode）

直接添加 MCP Endpoint URL：

```text
https://mcp.example.com/mcp/gemini/<YOUR_GEMINI_PATH_SECRET>
```

---

## 安全建议

- **网络层源 IP 白名单**：应用代码刻意不做硬编码源 IP 拦截，推荐在云厂商 VPC 防火墙或安全组层对 443 端口配置最小化源 IP 白名单。
- **严禁裸奔 HTTP**：所有远程客户端必须经由 TLS 1.2/1.3 HTTPS 访问。
- **密钥隔离**：`.env` 权限保持 `0600`；若使用反向代理，务必确保 `/mcp/gemini/<secret>` 不写入明文 `access_log`。

---

## License

暂未指定开源协议（建议根据仓库公开/私有属性选择 `MIT` 或保留为私有无协议）。
