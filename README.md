# magpie-plugin-hubway

[HUBWAY](https://hubway.cc)（`hubway.cc` / `z.hubway.cc`）的独立 **Magpie / Agent2API** 提供商插件，集成浏览器登录、网页令牌登录、多账号管理、余额/额度查询、每日签到与网关对话能力。

## 功能特性

- **三种登录方式**
  1. **HUBWAY 浏览器登录（支持自动签到）**：一键拉起独立临时配置目录的 Chrome / Edge 浏览器窗口打开 `https://hubway.cc/login`，由用户完成登录（支持 Cloudflare Turnstile、2FA 及第三方登录），通过 CDP 安全读取 `localStorage` 会话令牌后自动关闭窗口，并自动获取/创建可用的网关 API Key。
  2. **HUBWAY 网页令牌（支持自动签到）**：手动粘贴 `auth_token`（或含 `auth_token` / `refresh_token` 的 JSON）与可选 `refresh_token`、`apiKey`。
  3. **HUBWAY API key（仅接口调用，无法签到）**：仅配置 `sk-...` 密钥用于模型推理（无网页会话时签到会提示 `ineligible`）。
- **每日签到（`/daily-benefits`）**
  - 自动对接 `GET /api/v1/checkins/access`、`GET /api/v1/checkins/overview`、`POST /api/v1/checkins/claim`。
  - 支持读取当日签到状态（`claimed` / `done` / `inactive` / `ineligible` / `captcha` / `failed`）、本月累计签到天数、连续签到天数、奖励金额（如 `$0.50`）与北京时间次日 `00:00` 重置时间。
  - 会话 `401` 过期时自动使用 `refresh_token` 调用 `/api/v1/auth/refresh` 续期并写回账号凭据。
- **余额与额度查询**
  - 读取账户钱包余额（USD）、活跃订阅额度、今日消费统计以及每日签到状态卡片。
- **网关对话与模型列表**
  - 拉取 `https://z.hubway.cc/v1/models` 实时模型列表，按模型协议自动匹配 `@ai-sdk/openai`（Responses）、`@ai-sdk/anthropic`（Messages）、`@ai-sdk/google`（Gemini）或 `@ai-sdk/openai-compatible`（Chat Completions）。

## 在 Agent2API 中安装

### 方式一：插件市场直接搜索安装

将本插件目录作为独立的 GitHub 公开仓库推送，并在仓库 **Topics** 中添加 **`magpie-plugin`** 标签：

1. 推送 `magpie-plugin-hubway/` 目录内的文件到独立的 GitHub 公开仓库（确保 `package.json` 和 `index.mjs` 位于仓库根目录）。
2. 在 GitHub 仓库的 **About → Topics** 中添加 `magpie-plugin`。
3. 等待社区插件聚合目录同步（Agent2API 客户端默认每 6 小时自动刷新目录，也可在设置中手动刷新），即可直接在 Agent2API **「插件 → 提供商插件」** 中搜索 **`hubway`** 一键安装。

### 方式二：通过 GitHub 仓库地址直接安装（无需等待收录，也无需下载到本地）

在 Agent2API **「插件」** 页面的远程安装入口中，直接输入你的 GitHub 仓库地址即可拉取安装：

- `sudojia/magpie-plugin-hubway`
- 或 `https://github.com/sudojia/magpie-plugin-hubway`

## 在 `magpie` 中安装

```sh
magpie plugin add sudojia/magpie-plugin-hubway
magpie plugin login hubway
magpie accounts checkin
```

## 登录与使用

1. 安装并启用 **HUBWAY** 插件后，前往 **「账号」** → 添加 **HUBWAY** 账号 → 选择 **「HUBWAY 浏览器登录（支持自动签到）」** 完成登录。
2. 前往 **「签到中心」** 即可手动或定时自动执行每日签到。

## 可选配置

- `panelUrl`：默认 `https://hubway.cc`
- `baseUrl`：默认 `https://z.hubway.cc/v1`
- 插件开关 `autoCreateKey`（默认开启）：使用浏览器或网页令牌登录时自动读取已有 API Key 或在可用分组创建一个 Key。
- 环境变量 `HUBWAY_BROWSER`：当系统未自动检测到 Chrome / Edge 时，可指定浏览器可执行文件路径。

## 运行测试

```sh
node --test test/hubway.test.mjs
```

