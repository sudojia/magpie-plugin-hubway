// HUBWAY (hubway.cc) 独立 Magpie / Agent2API 插件
//
// 核心能力：
//   1. 集成登录：
//      - 浏览器一键登录（CDP 读取登录后的 localStorage 会话，自动过 Turnstile）
//      - 网页令牌登录（支持粘贴 auth_token / refresh_token 或 JSON）
//      - API Key 登录（用于纯接口调用）
//   2. 每日签到（https://hubway.cc/daily-benefits）：
//      - 对接 /api/v1/checkins/access、/api/v1/checkins/overview、/api/v1/checkins/claim
//      - 401 自动使用 refresh_token 续期并写回账号凭据
//      - 精确计算连续签到天数、本月已签天数、奖励金额与下一次北京时间 0 点重置时间
//   3. 余额与额度查询（/api/v1/auth/me、/api/v1/usage/dashboard/stats、/api/v1/subscriptions/active）
//   4. 网关模型拉取与对话代理（https://z.hubway.cc/v1）

import { chooseBrowserApiKey, openBrowserSession } from "./browser.mjs"

const PROVIDER = "hubway"
const PANEL_SITE = "https://hubway.cc"
const GATEWAY_BASE = "https://z.hubway.cc/v1"
const BEIJING_TZ = "Asia/Shanghai"
const DEFAULT_KEY_NAME = "agent2api-hubway"
const UNAVAILABLE_KEY_STATUS = /(?:disabled|inactive|expired|revoked|banned|deleted|禁用|停用|失效|过期|已删|封禁)/i

const ICON_DATA_URI =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMjggMTI4IiBmaWxsPSJub25lIj4KICA8ZGVmcz4KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0iYmciIHgxPSIxMiIgeTE9IjgiIHgyPSIxMTYiIHkyPSIxMjAiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIj4KICAgICAgPHN0b3Agb2Zmc2V0PSIwJSIgc3RvcC1jb2xvcj0iIzBEMUYyNCIvPgogICAgICA8c3RvcCBvZmZzZXQ9IjEwMCUiIHN0b3AtY29sb3I9IiMwNzExMTYiLz4KICAgIDwvbGluZWFyR3JhZGllbnQ+CiAgICA8bGluZWFyR3JhZGllbnQgaWQ9ImFjY2VudCIgeDE9IjI4IiB5MT0iMjQiIHgyPSIxMDAiIHkyPSIxMDQiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIj4KICAgICAgPHN0b3Agb2Zmc2V0PSIwJSIgc3RvcC1jb2xvcj0iIzJERDRCRiIvPgogICAgICA8c3RvcCBvZmZzZXQ9IjEwMCUiIHN0b3AtY29sb3I9IiMwRDk0ODgiLz4KICAgIDwvbGluZWFyR3JhZGllbnQ+CiAgPC9kZWZzPgogIDxyZWN0IHdpZHRoPSIxMjgiIGhlaWdodD0iMTI4IiByeD0iMjgiIGZpbGw9InVybCgjYmcpIi8+CiAgPHJlY3QgeD0iMyIgeT0iMyIgd2lkdGg9IjEyMiIgaGVpZ2h0PSIxMjIiIHJ4PSIyNSIgc3Ryb2tlPSIjMUUzQTQyIiBzdHJva2Utd2lkdGg9IjIiLz4KICA8cGF0aCBkPSJNMzYgMzJWOTZNOTIgMzJWOTZNMzYgNjRIOTIiIHN0cm9rZT0idXJsKCNhY2NlbnQpIiBzdHJva2Utd2lkdGg9IjE0IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz4KICA8Y2lyY2xlIGN4PSI5MiIgY3k9IjMyIiByPSI4IiBmaWxsPSIjNUVFQUQ0Ii8+Cjwvc3ZnPg=="

const SEED_MODELS = {
  "gpt-5.4": {
    id: "gpt-5.4",
    name: "GPT-5.4",
    npm: "@ai-sdk/openai",
    limit: { context: 1050000, output: 128000 },
    tool_call: true,
    reasoning: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    variants: { low: {}, medium: {}, high: {}, xhigh: {} },
  },
  "gpt-5.2": {
    id: "gpt-5.2",
    name: "GPT-5.2",
    npm: "@ai-sdk/openai",
    limit: { context: 400000, output: 128000 },
    tool_call: true,
    reasoning: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    variants: { low: {}, medium: {}, high: {}, xhigh: {} },
  },
  "claude-sonnet-4-6": {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    npm: "@ai-sdk/anthropic",
    limit: { context: 200000, output: 64000 },
    tool_call: true,
    reasoning: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    variants: { low: {}, medium: {}, high: {} },
  },
  "claude-opus-4-6": {
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    npm: "@ai-sdk/anthropic",
    limit: { context: 200000, output: 64000 },
    tool_call: true,
    reasoning: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    variants: { low: {}, medium: {}, high: {} },
  },
  "gemini-2.5-pro": {
    id: "gemini-2.5-pro",
    name: "Gemini 2.5 Pro",
    npm: "@ai-sdk/google",
    limit: { context: 1048576, output: 65536 },
    tool_call: true,
    reasoning: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    variants: { low: {}, medium: {}, high: {} },
  },
}

const str = (value) => (typeof value === "string" ? value.trim() : "")

function normalizeUrl(raw, fallback) {
  const text = str(raw) || fallback
  return text.replace(/\/+$/, "")
}

function panelApiBase(panelSite) {
  const clean = normalizeUrl(panelSite, PANEL_SITE)
  return clean.endsWith("/api/v1") ? clean : `${clean}/api/v1`
}

function gatewayRoot(baseUrl) {
  return normalizeUrl(baseUrl, GATEWAY_BASE).replace(/\/v1(?:beta)?\/?$/, "")
}

function jwtExpMs(token) {
  const parts = str(token).split(".")
  if (parts.length !== 3) return 0
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    const exp = Number(payload?.exp)
    if (!Number.isFinite(exp) || exp <= 0) return 0
    return exp < 1e11 ? exp * 1000 : exp
  } catch {
    return 0
  }
}

function beijingToday() {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: BEIJING_TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date())
    const get = (type) => parts.find((part) => part.type === type)?.value ?? ""
    return `${get("year")}-${get("month")}-${get("day")}`
  } catch {
    const d = new Date(Date.now() + 8 * 3600_000)
    return d.toISOString().slice(0, 10)
  }
}

function shiftIsoDate(dateStr, deltaDays) {
  const dt = new Date(`${dateStr}T00:00:00Z`)
  if (Number.isNaN(dt.getTime())) return ""
  dt.setUTCDate(dt.getUTCDate() + deltaDays)
  return dt.toISOString().slice(0, 10)
}

function nextBeijingMidnightIso(todayStr) {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(str(todayStr)) ? str(todayStr) : beijingToday()
  const next = shiftIsoDate(base, 1)
  return next ? `${next}T00:00:00+08:00` : ""
}

function formatUsdFromCents(cents) {
  const num = Number(cents)
  if (!Number.isFinite(num)) return "$0.00"
  return `$${(num / 100).toFixed(2)}`
}

function formatUsd(amount) {
  const num = Number(amount)
  if (!Number.isFinite(num)) return "$0.00"
  return `$${num.toFixed(2)}`
}

function computeStreak(checkins, today) {
  const dates = new Set(
    (Array.isArray(checkins) ? checkins : [])
      .map((item) => (typeof item === "string" ? item : item?.date))
      .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(str(date))),
  )
  let cursor = dates.has(today) ? today : shiftIsoDate(today, -1)
  let streak = 0
  while (cursor && dates.has(cursor)) {
    streak += 1
    cursor = shiftIsoDate(cursor, -1)
  }
  return streak
}

function countMonthCheckins(checkins, monthPrefix) {
  return (Array.isArray(checkins) ? checkins : []).filter((item) => {
    const date = typeof item === "string" ? item : item?.date
    return typeof date === "string" && date.startsWith(monthPrefix)
  }).length
}

function computePendingGrants(state, today, source = "web", rules = {}) {
  if (!today || rules?.enabled === false || state?.scenario === "paused") return []
  const grants = Array.isArray(state?.grants) ? state.grants : []
  const checkins = Array.isArray(state?.checkins) ? state.checkins : []
  const hasGrant = (id) => grants.some((item) => item?.id === id)
  const pending = []

  if (!hasGrant(`daily:${today}`)) {
    pending.push({
      id: `daily:${today}`,
      date: today,
      kind: "daily",
      cents: Number(rules.daily) || 0,
      source,
    })
  }
  if (!hasGrant(`visit:${today}`)) {
    pending.push({
      id: `visit:${today}`,
      date: today,
      kind: "visit",
      cents: Number(rules.visit) || 0,
      source,
    })
  }

  const month = today.slice(0, 7)
  const monthDays =
    countMonthCheckins(checkins, month) + (checkins.some((item) => item?.date === today) ? 0 : 1)
  const milestones = Array.isArray(rules?.milestones) ? rules.milestones : []
  for (const milestone of milestones) {
    const days = Number(milestone?.days)
    if (!Number.isFinite(days) || days <= 0) continue
    const grantId = `milestone:${month}:${days}`
    if (monthDays >= days && !hasGrant(grantId)) {
      pending.push({
        id: grantId,
        date: today,
        kind: "milestone",
        cents: Number(milestone?.cents) || 0,
        source,
        threshold: days,
      })
    }
  }
  return pending
}

function apiKeyOf(auth) {
  return str(auth?.key) || str(auth?.access) || str(auth?.metadata?.apiKey)
}

function panelTokenOf(auth) {
  return (
    str(auth?.panelToken) ||
    str(auth?.metadata?.panelToken) ||
    str(auth?.metadata?.accessToken)
  )
}

function refreshTokenOf(auth) {
  return str(auth?.refresh) || str(auth?.metadata?.refreshToken)
}

function userIdOf(auth) {
  return str(auth?.uid) || str(auth?.metadata?.userId)
}

function emailOf(auth) {
  return str(auth?.email) || str(auth?.metadata?.email) || str(auth?.accountId)
}

function parseTokenInput(raw) {
  const text = str(raw)
  if (!text) return null
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
      const accessToken =
        str(parsed.auth_token) ||
        str(parsed.access_token) ||
        str(parsed.accessToken) ||
        str(parsed.panelToken) ||
        str(parsed.token)
      const refreshToken =
        str(parsed.refresh_token) || str(parsed.refreshToken) || str(parsed.refresh)
      const apiKey = str(parsed.apiKey) || str(parsed.key)
      const expiresAt = Number(parsed.token_expires_at ?? parsed.expiresAt ?? parsed.expires ?? 0)
      return {
        accessToken,
        refreshToken,
        apiKey,
        expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : 0,
      }
    } catch {
      return null
    }
  }
  const clean = text.replace(/^Bearer\s+/i, "").trim()
  return clean ? { accessToken: clean, refreshToken: "", apiKey: "", expiresAt: 0 } : null
}

function extractList(data) {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== "object") return []
  for (const field of ["items", "list", "records", "rows", "data"]) {
    if (Array.isArray(data[field])) return data[field]
  }
  return []
}

function maskApiKey(raw) {
  const key = str(raw)
  if (!key) return ""
  if (key.length <= 8) return `${key.slice(0, 2)}...${key.slice(-2)}`
  return `${key.slice(0, 6)}...${key.slice(-4)}`
}

function normalizePanelApiKey(item, index = 0) {
  if (!item || typeof item !== "object") return null
  const key = str(item.key)
  if (!key) return null
  const group = item.group && typeof item.group === "object" ? item.group : {}
  const status = str(item.status ?? item.state)
  const groupId = Number(item.group_id ?? item.groupId ?? group.id) || 0
  const groupName =
    str(item.group_name ?? item.groupName) ||
    str(group.name ?? group.display_name ?? group.label) ||
    (groupId ? `分组 ${groupId}` : "")
  const id = str(String(item.id ?? item.key_id ?? item.keyId ?? item.uuid ?? ""))
  const name =
    str(item.name ?? item.label ?? item.remark ?? item.title) || (id ? `Key #${id}` : `Key ${index + 1}`)
  const disabled =
    item.enabled === false ||
    item.disabled === true ||
    item.is_active === false ||
    item.isActive === false ||
    UNAVAILABLE_KEY_STATUS.test(status)
  return {
    id,
    name,
    key,
    maskedKey: maskApiKey(key),
    groupId,
    groupName,
    status,
    usable: key.startsWith("sk-") && !disabled,
  }
}

function usablePanelApiKeys(keys) {
  return (Array.isArray(keys) ? keys : []).filter((item) => item?.usable && item?.key)
}

function publicPanelApiKeys(keys) {
  return usablePanelApiKeys(keys).map((item) => ({
    id: item.id,
    name: item.name,
    groupId: item.groupId,
    groupName: item.groupName,
    maskedKey: item.maskedKey,
    status: item.status,
  }))
}

function matchPanelApiKey(keys, { preferredKeyId = "", preferredKeyName = "", allowSingle = true } = {}) {
  const usable = usablePanelApiKeys(keys)
  const wantedId = str(preferredKeyId)
  const wantedName = str(preferredKeyName)
  const preferredRequested = Boolean(wantedId || wantedName)
  let key = null

  if (wantedId) {
    key =
      usable.find((item) => item.id === wantedId || item.name.toLowerCase() === wantedId.toLowerCase()) ||
      null
  }
  if (!key && wantedName) {
    const lowered = wantedName.toLowerCase()
    const exact = usable.filter((item) => item.name.toLowerCase() === lowered)
    const partial = usable.filter((item) => item.name.toLowerCase().includes(lowered))
    key = exact.length === 1 ? exact[0] : partial.length === 1 ? partial[0] : null
  }
  if (!key && !preferredRequested && allowSingle && usable.length === 1) key = usable[0]

  return {
    key,
    usable,
    preferredRequested,
    missingPreferred: preferredRequested && !key,
  }
}

async function listPanelApiKeys(
  panelBase,
  token,
  { signal, fetchImpl = fetch, pageSize = 100 } = {},
) {
  const listRes = await panelRequest(panelBase, "/keys", {
    token,
    query: { page: 1, page_size: pageSize },
    signal,
    fetchImpl,
  })
  if (!listRes.ok) {
    return {
      ok: false,
      status: listRes.status,
      message: listRes.message || `HTTP ${listRes.status}`,
      keys: [],
    }
  }
  const keys = extractList(listRes.data)
    .map((item, index) => normalizePanelApiKey(item, index))
    .filter(Boolean)
  return { ok: true, keys }
}

async function createPanelApiKey(panelBase, token, { signal, fetchImpl = fetch } = {}) {
  const groupsRes = await panelRequest(panelBase, "/groups/available", {
    token,
    signal,
    fetchImpl,
  })
  const groups = groupsRes.ok ? extractList(groupsRes.data) : []
  const activeGroup = groups.find((group) => {
    const status = str(group?.status).toLowerCase()
    return Number(group?.id) > 0 && (!status || !UNAVAILABLE_KEY_STATUS.test(status))
  })
  const groupId = Number(activeGroup?.id) || 0
  if (!groupId) return null

  const createRes = await panelRequest(panelBase, "/keys", {
    method: "POST",
    token,
    body: { name: DEFAULT_KEY_NAME, group_id: groupId },
    signal,
    fetchImpl,
  })
  const createdKey = str(createRes.data?.key)
  if (!createRes.ok || !createdKey.startsWith("sk-")) return null

  return {
    id: str(String(createRes.data?.id ?? createRes.data?.key_id ?? "")),
    name: str(createRes.data?.name) || DEFAULT_KEY_NAME,
    key: createdKey,
    maskedKey: maskApiKey(createdKey),
    groupId,
    groupName:
      str(activeGroup?.name ?? activeGroup?.display_name ?? activeGroup?.label) ||
      `分组 ${groupId}`,
    status: str(createRes.data?.status ?? createRes.data?.state) || "active",
    usable: true,
  }
}

function panelApiKeyMetadata(selected, keys) {
  const availableApiKeys = publicPanelApiKeys(keys)
  return {
    ...(selected?.key ? { apiKey: selected.key } : {}),
    ...(selected?.id ? { apiKeyId: selected.id } : {}),
    ...(selected?.name ? { apiKeyName: selected.name } : {}),
    ...(selected?.groupId ? { groupId: selected.groupId } : {}),
    ...(selected?.groupName ? { groupName: selected.groupName } : {}),
    ...(availableApiKeys.length ? { availableApiKeys } : {}),
  }
}

function panelResolutionMetadata(resolved) {
  return {
    ...(resolved?.apiKey ? { apiKey: resolved.apiKey } : {}),
    ...(resolved?.apiKeyId ? { apiKeyId: resolved.apiKeyId } : {}),
    ...(resolved?.apiKeyName ? { apiKeyName: resolved.apiKeyName } : {}),
    ...(resolved?.groupId ? { groupId: resolved.groupId } : {}),
    ...(resolved?.groupName ? { groupName: resolved.groupName } : {}),
    ...(resolved?.availableApiKeys?.length
      ? { availableApiKeys: resolved.availableApiKeys }
      : {}),
  }
}

async function panelRequest(
  panelBase,
  path,
  { method = "GET", token = "", body, query, signal, fetchImpl = fetch } = {},
) {
  const url = new URL(`${normalizeUrl(panelBase, `${PANEL_SITE}/api/v1`)}${path}`)
  if (method === "GET") {
    url.searchParams.set("timezone", BEIJING_TZ)
  }
  if (query && typeof query === "object") {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v))
    }
  }
  const headers = {
    accept: "application/json",
    "accept-language": "zh-CN",
    "x-user-ui-request": "1",
  }
  if (token) headers.authorization = `Bearer ${token}`
  if (body !== undefined) headers["content-type"] = "application/json"

  const res = await fetchImpl(url.href, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: signal ?? AbortSignal.timeout(12_000),
  })

  const rawText = await res.text()
  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch {
    parsed = undefined
  }

  const hasEnvelope = parsed && typeof parsed === "object" && "code" in parsed
  const code = hasEnvelope ? parsed.code : undefined
  const ok = res.ok && (!hasEnvelope || code === 0)
  const data =
    hasEnvelope && code === 0
      ? parsed.data
      : parsed && typeof parsed === "object" && "data" in parsed && code === undefined
        ? parsed.data
        : parsed

  return {
    status: res.status,
    ok,
    code,
    data,
    reason: parsed && typeof parsed === "object" ? parsed.reason : undefined,
    message:
      parsed && typeof parsed === "object" && typeof parsed.message === "string"
        ? parsed.message
        : !res.ok
          ? `HTTP ${res.status}`
          : undefined,
  }
}

async function refreshPanelSession(panelBase, refreshToken, signal, fetchImpl = fetch) {
  const clean = str(refreshToken)
  if (!clean) return { ok: false, expired: false, message: "缺少 refresh_token" }
  try {
    const res = await panelRequest(panelBase, "/auth/refresh", {
      method: "POST",
      body: { refresh_token: clean },
      signal,
      fetchImpl,
    })
    if (!res.ok) {
      const expired = res.status === 401 || res.status === 403 || res.status === 400
      return { ok: false, expired, status: res.status, message: res.message || `HTTP ${res.status}` }
    }
    const data = res.data ?? {}
    const accessToken = str(data.access_token)
    if (!accessToken) {
      return { ok: false, expired: true, message: "刷新会话未返回新的 access_token" }
    }
    const expiresIn = Number(data.expires_in)
    const expiresAt =
      Number.isFinite(expiresIn) && expiresIn > 0
        ? Date.now() + expiresIn * 1000
        : jwtExpMs(accessToken)
    return {
      ok: true,
      accessToken,
      refreshToken: str(data.refresh_token) || clean,
      expiresAt,
    }
  } catch (err) {
    return { ok: false, expired: false, message: String(err?.message ?? err) }
  }
}

async function fetchProfile(panelBase, token, signal, fetchImpl = fetch) {
  return panelRequest(panelBase, "/auth/me", { token, signal, fetchImpl })
}

async function resolvePanelApiKey(
  panelBase,
  token,
  {
    autoCreate = true,
    preferredKeyId = "",
    preferredKeyName = "",
    allowSingle = true,
    signal,
    fetchImpl = fetch,
  } = {},
) {
  let listed
  try {
    listed = await listPanelApiKeys(panelBase, token, { signal, fetchImpl })
  } catch (err) {
    return {
      apiKey: "",
      groupId: 0,
      availableApiKeys: [],
      usableCount: 0,
      needsSelection: false,
      listError: String(err?.message ?? err),
    }
  }

  if (!listed.ok) {
    return {
      apiKey: "",
      groupId: 0,
      availableApiKeys: [],
      usableCount: 0,
      needsSelection: false,
      listError: listed.message,
    }
  }

  const matched = matchPanelApiKey(listed.keys, {
    preferredKeyId,
    preferredKeyName,
    allowSingle,
  })
  let selected = matched.key
  let created = false

  if (!selected && !matched.preferredRequested && autoCreate && matched.usable.length === 0) {
    try {
      selected = await createPanelApiKey(panelBase, token, { signal, fetchImpl })
      created = Boolean(selected)
    } catch {}
  }

  const allKeys = selected && !listed.keys.includes(selected) ? [...listed.keys, selected] : listed.keys
  return {
    apiKey: selected?.key || "",
    apiKeyId: selected?.id || "",
    apiKeyName: selected?.name || "",
    groupId: selected?.groupId || 0,
    groupName: selected?.groupName || "",
    availableApiKeys: publicPanelApiKeys(allKeys),
    usableCount: matched.usable.length + (created ? 1 : 0),
    needsSelection: !selected && matched.usable.length > 1,
    missingPreferred: !selected && matched.missingPreferred,
    created,
  }
}

function buildUpdatedAuth(auth, updates) {
  const nextPanelToken = updates.panelToken ?? panelTokenOf(auth)
  const nextRefreshToken = updates.refreshToken ?? refreshTokenOf(auth)
  const nextApiKey = updates.apiKey ?? apiKeyOf(auth)
  const nextExpires = updates.expiresAt ?? auth?.expires ?? 0
  const nextMeta = {
    ...(auth?.metadata ?? {}),
    ...(nextPanelToken ? { panelToken: nextPanelToken } : {}),
    ...(nextRefreshToken ? { refreshToken: nextRefreshToken } : {}),
    ...(nextApiKey ? { apiKey: nextApiKey } : {}),
    ...(nextExpires ? { tokenExpiresAt: nextExpires } : {}),
  }
  for (const field of [
    "apiKeyId",
    "apiKeyName",
    "groupId",
    "groupName",
    "availableApiKeys",
  ]) {
    if (Object.hasOwn(updates, field)) nextMeta[field] = updates[field]
  }

  if (auth?.type === "oauth" || "refresh" in (auth ?? {})) {
    return {
      ...auth,
      type: "oauth",
      access: nextApiKey,
      refresh: nextRefreshToken,
      expires: Number.isFinite(nextExpires) && nextExpires >= 0 ? nextExpires : 0,
      panelToken: nextPanelToken,
      metadata: nextMeta,
    }
  }

  return {
    ...auth,
    type: "api",
    key: nextApiKey,
    metadata: {
      ...nextMeta,
      accessToken: nextPanelToken,
    },
  }
}

async function persistAuth(input, auth, updates) {
  const next = buildUpdatedAuth(auth, updates)
  try {
    await input?.client?.auth?.set?.({ path: { id: PROVIDER }, body: next })
  } catch {}
  return next
}

function inferModelSpec(id, row = {}) {
  const lower = id.toLowerCase()
  const seed = SEED_MODELS[id]
  // 统一走 OpenAI 原生 Responses（/v1/responses），与 HUBWAY 网关的规范入口保持一致；
  // 不声明 @ai-sdk/openai-compatible，避免落到 Chat Completions 兼容路径。
  let npm = "@ai-sdk/openai"
  let context = 128000
  let output = 32768
  let reasoning = false
  let imageIn = false
  let variants

  if (lower.startsWith("claude")) {
    npm = "@ai-sdk/anthropic"
    context = 200000
    output = 64000
    reasoning = true
    imageIn = true
    variants = { low: {}, medium: {}, high: {} }
  } else if (lower.startsWith("gemini")) {
    npm = "@ai-sdk/google"
    context = 1048576
    output = 65536
    reasoning = true
    imageIn = true
    variants = { low: {}, medium: {}, high: {} }
  } else if (/^(gpt-5|gpt-6|o1|o3|o4|codex)/i.test(lower)) {
    npm = "@ai-sdk/openai"
    context = lower.includes("5.2") || lower.includes("mini") ? 400000 : 1050000
    output = 128000
    reasoning = true
    imageIn = !lower.includes("spark")
    variants = { low: {}, medium: {}, high: {}, xhigh: {} }
  } else if (lower.startsWith("gpt-4")) {
    npm = "@ai-sdk/openai"
    context = 128000
    output = 16384
    imageIn = true
  }

  if (seed) return seed
  return {
    id,
    name: str(row.display_name) || str(row.name) || id,
    npm,
    limit: {
      context: Number(row.context_length ?? row.context_window) || context,
      output: Number(row.max_output_tokens ?? row.max_tokens) || output,
    },
    tool_call: true,
    reasoning,
    modalities: { input: imageIn ? ["text", "image"] : ["text"], output: ["text"] },
    ...(variants ? { variants } : {}),
  }
}

function modelEntry(spec, baseUrl) {
  const root = gatewayRoot(baseUrl)
  const url = spec.npm === "@ai-sdk/google" ? `${root}/v1beta` : `${root}/v1`
  return {
    id: spec.id,
    name: spec.name || spec.id,
    api: { id: spec.id, url, npm: spec.npm },
    limit: spec.limit,
    tool_call: spec.tool_call !== false,
    reasoning: spec.reasoning === true,
    modalities: spec.modalities ?? { input: ["text"], output: ["text"] },
    ...(spec.variants ? { variants: spec.variants } : {}),
  }
}

export const _internal = {
  PROVIDER,
  PANEL_SITE,
  GATEWAY_BASE,
  panelApiBase,
  gatewayRoot,
  jwtExpMs,
  beijingToday,
  shiftIsoDate,
  nextBeijingMidnightIso,
  formatUsdFromCents,
  formatUsd,
  computeStreak,
  countMonthCheckins,
  computePendingGrants,
  parseTokenInput,
  extractList,
  maskApiKey,
  normalizePanelApiKey,
  listPanelApiKeys,
  matchPanelApiKey,
  panelApiKeyMetadata,
  panelResolutionMetadata,
  apiKeyOf,
  panelTokenOf,
  refreshTokenOf,
  userIdOf,
  emailOf,
  panelRequest,
  refreshPanelSession,
  resolvePanelApiKey,
  buildUpdatedAuth,
  inferModelSpec,
  modelEntry,
}

export const HubwayPlugin = async (input, options = {}) => {
  const panelSite = normalizeUrl(options?.panelUrl, PANEL_SITE)
  const panelBase = panelApiBase(panelSite)
  const baseUrl = normalizeUrl(options?.baseUrl, GATEWAY_BASE)
  const loginUrl = `${panelSite}/login`
  const originUrl = new URL(panelSite)
  const targetPrefixes = [
    `${originUrl.origin}/`,
    originUrl.hostname.startsWith("www.")
      ? `https://${originUrl.hostname.slice(4)}/`
      : `https://www.${originUrl.hostname}/`,
  ]

  const shouldAutoCreateKey = () => {
    try {
      return input?.magpie?.option?.(PROVIDER, "autoCreateKey") !== false
    } catch {
      return true
    }
  }

  // 短 TTL 内存缓存：模型列表和 Key 解析在对话期间会被宿主反复调用，
  // 每次都打网关会直接拖慢首字（网关单次往返 0.8–1.6s）。
  const modelCache = { at: 0, key: "", models: null }
  const keyResolutionCache = new Map()
  const usageCache = new Map()
  const askCache = new Map()
  const MODEL_CACHE_MS = 10 * 60_000
  const KEY_CACHE_MS = 5 * 60_000
  const USAGE_CACHE_MS = 60_000
  const ASK_CACHE_MS = 30_000

  function cachedKeyResolution(token, preferredKeyId, preferredKeyName) {
    const cacheKey = `${token}|${str(preferredKeyId)}|${str(preferredKeyName)}`
    const hit = keyResolutionCache.get(cacheKey)
    if (hit && Date.now() - hit.at < KEY_CACHE_MS) return hit.value
    keyResolutionCache.delete(cacheKey)
    return null
  }

  function rememberKeyResolution(token, preferredKeyId, preferredKeyName, value) {
    if (!value?.apiKey || value.needsSelection || value.missingPreferred) return
    keyResolutionCache.set(`${token}|${str(preferredKeyId)}|${str(preferredKeyName)}`, {
      at: Date.now(),
      value,
    })
  }

  // 并发请求（如 checkin 并行拉 access + overview）同时 401 时只续期一次，
  // 避免重复消耗 refresh_token（服务端通常会轮换，第二个旧 token 会被判失效）。
  const inflightRefresh = new Map()

  async function refreshOnce(refreshToken) {
    const key = str(refreshToken)
    if (!key) return refreshPanelSession(panelBase, refreshToken)
    const running = inflightRefresh.get(key)
    if (running) return running
    const task = refreshPanelSession(panelBase, key).finally(() => {
      inflightRefresh.delete(key)
    })
    inflightRefresh.set(key, task)
    return task
  }

  async function runWithPanelRefresh(auth, fn) {
    let token = panelTokenOf(auth)
    if (!token) return { missingToken: true }
    let res = await fn(token)
    if (res?.status !== 401) return { res, auth, token }

    const rt = refreshTokenOf(auth)
    if (!rt) return { res, auth, token, expired: true }
    const renewed = await refreshOnce(rt)
    if (!renewed.ok) {
      return { res, auth, token, expired: renewed.expired, refreshError: renewed.message }
    }
    const nextAuth = await persistAuth(input, auth, {
      panelToken: renewed.accessToken,
      refreshToken: renewed.refreshToken,
      expiresAt: renewed.expiresAt,
    })
    res = await fn(renewed.accessToken)
    return { res, auth: nextAuth, token: renewed.accessToken, renewed: true }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "HUBWAY",
        npm: "@ai-sdk/openai",
        api: baseUrl,
        models: Object.fromEntries(
          Object.entries(SEED_MODELS).map(([id, spec]) => [id, modelEntry(spec, baseUrl)]),
        ),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON_DATA_URI,
      options: [
        {
          key: "autoCreateKey",
          label: "无可用 API Key 时自动创建",
          description:
            "登录时读取账号已有 API Key；有多把时由你选择，完全没有可用 Key 时才自动在可用分组创建一个。",
          default: true,
          labels: {
            zh: "无可用 API Key 时自动创建",
            en: "Create an API key only when none is available",
          },
          descriptions: {
            zh: "登录时读取账号已有 API Key；有多把时由你选择，完全没有可用 Key 时才自动在可用分组创建一个。",
            en: "Read existing account API keys on sign-in. Multiple keys are selected by the user; a new key is created only when none is available.",
          },
        },
      ],

      same(a, b) {
        const uidA = userIdOf(a)
        const uidB = userIdOf(b)
        if (uidA && uidB) return uidA === uidB
        const emailA = emailOf(a).toLowerCase()
        const emailB = emailOf(b).toLowerCase()
        if (emailA && emailB) return emailA === emailB
        const keyA = apiKeyOf(a)
        const keyB = apiKeyOf(b)
        if (keyA && keyB) return keyA === keyB
        return undefined
      },

      async refresh(auth) {
        const rt = refreshTokenOf(auth)
        const currentPanel = panelTokenOf(auth)
        if (!rt) {
          if (currentPanel) return null
          throw Object.assign(new Error("该账号没有可用于续期的 refresh_token"), {
            signIn: "expired",
          })
        }
        const renewed = await refreshPanelSession(panelBase, rt)
        if (!renewed.ok) {
          if (renewed.expired) {
            throw Object.assign(
              new Error(`HUBWAY 网页会话已过期：${renewed.message}`),
              { signIn: "expired" },
            )
          }
          throw new Error(`刷新 HUBWAY 会话失败：${renewed.message}`)
        }

        let apiKey = apiKeyOf(auth)
        let keyMetadata = {}
        if (!apiKey) {
          const resolved = await resolvePanelApiKey(panelBase, renewed.accessToken, {
            autoCreate: shouldAutoCreateKey(),
            preferredKeyId: str(auth?.metadata?.apiKeyId),
            preferredKeyName: str(auth?.metadata?.apiKeyName),
          })
          apiKey = resolved.apiKey
          keyMetadata = panelResolutionMetadata(resolved)
        }

        return {
          access: apiKey,
          refresh: renewed.refreshToken,
          expires: renewed.expiresAt || 0,
          panelToken: renewed.accessToken,
          metadata: {
            ...(auth?.metadata ?? {}),
            panelToken: renewed.accessToken,
            refreshToken: renewed.refreshToken,
            ...(renewed.expiresAt ? { tokenExpiresAt: renewed.expiresAt } : {}),
            ...keyMetadata,
          },
        }
      },

      methods: [
        {
          type: "oauth",
          label: "HUBWAY 浏览器登录（支持自动签到）",
          browserMode: "plugin",
          authorize: async (_inputs, ctx) => {
            const session = await openBrowserSession(loginUrl, {
              targetPrefix: targetPrefixes,
            })
            return {
              url: "",
              instructions:
                "请在弹出的浏览器窗口中登录 HUBWAY（hubway.cc）。若账号有多把 API Key，窗口内会显示 Key 选择列表；选择完成后插件会自动读取会话并关闭窗口。",
              method: "auto",
              opened: true,
              callback: async (_code, meta, argSignal) => {
                const signal = argSignal || meta?.signal || ctx?.signal
                try {
                  const found = await session.session(5 * 60 * 1000, signal)
                  if (!found?.accessToken) {
                    return {
                      type: "failed",
                      error: signal?.aborted ? "登录已取消" : "登录超时，请重新发起浏览器登录",
                    }
                  }

                  const profileRes = await fetchProfile(panelBase, found.accessToken, signal)
                  if (!profileRes.ok) {
                    return {
                      type: "failed",
                      error: `获取账号信息失败：${profileRes.message || `HTTP ${profileRes.status}`}`,
                    }
                  }

                  const user = profileRes.data ?? found.user ?? {}
                  const uid = str(String(user.id ?? ""))
                  const email = str(user.email) || found.email || ""
                  const username = str(user.username)
                  const name = username || email || (uid ? `HUBWAY #${uid}` : "HUBWAY")
                  const expiresAt = found.expiresAt || jwtExpMs(found.accessToken)

                  let resolved = await resolvePanelApiKey(panelBase, found.accessToken, {
                    autoCreate: shouldAutoCreateKey(),
                    signal,
                  })
                  if (resolved.needsSelection) {
                    const selectedKey = await chooseBrowserApiKey(
                      (expression) => session.evaluate(expression),
                      resolved.availableApiKeys,
                      5 * 60 * 1000,
                      { signal },
                    )
                    if (!selectedKey) {
                      return {
                        type: "failed",
                        error:
                          "HUBWAY 账号有多把可用 API Key，但登录窗口已关闭或未完成选择。请重新登录并选择用于模型的 Key。",
                      }
                    }
                    resolved = await resolvePanelApiKey(panelBase, found.accessToken, {
                      autoCreate: shouldAutoCreateKey(),
                      preferredKeyId: selectedKey,
                      signal,
                    })
                  }

                  return {
                    type: "success",
                    access: resolved.apiKey,
                    refresh: found.refreshToken || "",
                    expires: expiresAt,
                    panelToken: found.accessToken,
                    ...(uid ? { uid } : {}),
                    ...(email ? { email } : {}),
                    name,
                    accountId: email || (uid ? `hubway-${uid}` : name),
                    metadata: {
                      userId: uid,
                      email,
                      username,
                      panelToken: found.accessToken,
                      refreshToken: found.refreshToken || "",
                      tokenExpiresAt: expiresAt,
                      ...panelResolutionMetadata(resolved),
                    },
                  }
                } catch (err) {
                  return {
                    type: "failed",
                    error: String(err?.message ?? err).slice(0, 500),
                  }
                } finally {
                  await session.close()
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "HUBWAY 网页令牌（支持自动签到）",
          prompts: [
            {
              type: "password",
              key: "accessToken",
              message: "网页 auth_token（或粘贴含 auth_token 的 JSON）",
              placeholder: "localStorage 中的 auth_token",
            },
            {
              type: "password",
              key: "refreshToken",
              message: "refresh_token（可选，用于自动续期）",
              placeholder: "localStorage 中的 refresh_token",
              optional: true,
            },
            {
              type: "password",
              key: "apiKey",
              message: "手动填写 API Key（可选；填写后优先使用）",
              placeholder: "sk-...",
              optional: true,
            },
          ],
          async ask(inputs) {
            const parsed = parseTokenInput(inputs?.accessToken)
            let token = parsed?.accessToken
            if (!token || str(inputs?.apiKey)) return null
            try {
              // 宿主会在输入时反复调用 ask；同一令牌 30 秒内复用结果，避免每次按键都打 /keys。
              const askKey = `${token}|${str(inputs?.refreshToken)}`
              const cachedAsk = askCache.get(askKey)
              if (cachedAsk && Date.now() - cachedAsk.at < ASK_CACHE_MS) return cachedAsk.value
              const remember = (value) => {
                askCache.set(askKey, { at: Date.now(), value })
                return value
              }

              // 每次调用单独计时，避免两次往返共享同一个 5s 预算。
              let listed = await listPanelApiKeys(panelBase, token, {
                signal: AbortSignal.timeout(6000),
              })
              if (!listed.ok && (listed.status === 401 || listed.status === 403)) {
                const refreshToken = str(inputs?.refreshToken) || parsed.refreshToken
                if (refreshToken) {
                  const renewed = await refreshPanelSession(
                    panelBase,
                    refreshToken,
                    AbortSignal.timeout(6000),
                  )
                  if (renewed.ok) {
                    token = renewed.accessToken
                    listed = await listPanelApiKeys(panelBase, token, {
                      signal: AbortSignal.timeout(6000),
                    })
                  }
                }
              }
              if (!listed.ok) return null
              const options = []
              const seen = new Set()
              for (const item of usablePanelApiKeys(listed.keys)) {
                const value = item.id || item.name
                if (!value || seen.has(value)) continue
                seen.add(value)
                options.push({
                  value,
                  label: [item.name, item.groupName, item.maskedKey].filter(Boolean).join(" · "),
                })
              }
              if (!options.length) return null
              const previous = str(inputs?.apiKeyId)
              const preferred = options.find((option) => option.value === previous)?.value
              return remember({
                key: "apiKeyId",
                type: "select",
                label: "选择用于模型列表与对话的 API Key",
                options,
                default: preferred || (options.length === 1 ? options[0].value : undefined),
              })
            } catch {
              return null
            }
          },
          authorize: async (inputs, ctx) => {
            const parsed = parseTokenInput(inputs?.accessToken)
            if (!parsed?.accessToken) {
              return { type: "failed", error: "请输入有效的 HUBWAY 网页 auth_token" }
            }
            let accessToken = parsed.accessToken
            let refreshToken = str(inputs?.refreshToken) || parsed.refreshToken
            let manualKey = str(inputs?.apiKey) || parsed.apiKey
            const signal = ctx?.signal

            let profileRes = await fetchProfile(panelBase, accessToken, signal)
            if (profileRes.status === 401 && refreshToken) {
              const renewed = await refreshPanelSession(panelBase, refreshToken, signal)
              if (renewed.ok) {
                accessToken = renewed.accessToken
                refreshToken = renewed.refreshToken
                profileRes = await fetchProfile(panelBase, accessToken, signal)
              }
            }
            if (!profileRes.ok) {
              return {
                type: "failed",
                error: `网页令牌无效或已过期：${profileRes.message || `HTTP ${profileRes.status}`}`,
              }
            }

            const user = profileRes.data ?? {}
            const uid = str(String(user.id ?? ""))
            const email = str(user.email)
            const username = str(user.username)
            const name = username || email || (uid ? `HUBWAY #${uid}` : "HUBWAY")
            const expiresAt = parsed.expiresAt || jwtExpMs(accessToken)

            let keyMetadata = {}
            if (manualKey) {
              let listedKeys = []
              try {
                const listed = await listPanelApiKeys(panelBase, accessToken, { signal })
                if (listed.ok) listedKeys = listed.keys
              } catch {}
              const matchedKey = listedKeys.find((item) => item.key === manualKey)
              keyMetadata = panelApiKeyMetadata(
                matchedKey || {
                  id: "",
                  name: "手动填写的 API Key",
                  key: manualKey,
                  maskedKey: maskApiKey(manualKey),
                  groupId: 0,
                  groupName: "",
                  status: "",
                  usable: manualKey.startsWith("sk-"),
                },
                listedKeys,
              )
            } else {
              const resolved = await resolvePanelApiKey(panelBase, accessToken, {
                autoCreate: shouldAutoCreateKey(),
                preferredKeyId: str(inputs?.apiKeyId),
                signal,
              })
              if (resolved.missingPreferred) {
                return {
                  type: "failed",
                  error: "所选 API Key 已不存在或已禁用，请重新登录并选择其他 Key。",
                }
              }
              if (resolved.needsSelection) {
                return {
                  type: "failed",
                  error: "该 HUBWAY 账号有多把可用 API Key，请重新登录并在下拉框中选择用于模型的 Key。",
                }
              }
              manualKey = resolved.apiKey
              keyMetadata = panelResolutionMetadata(resolved)
            }

            return {
              type: "success",
              key: manualKey,
              ...(uid ? { uid } : {}),
              ...(email ? { email } : {}),
              name,
              accountId: email || (uid ? `hubway-${uid}` : name),
              metadata: {
                userId: uid,
                email,
                username,
                accessToken,
                panelToken: accessToken,
                refreshToken,
                tokenExpiresAt: expiresAt,
                ...keyMetadata,
              },
            }
          },
        },
        {
          type: "api",
          label: "HUBWAY API key（仅接口调用，无法签到）",
          placeholder: "sk-...",
          authorize: async (inputs, ctx) => {
            const key = str(inputs?.key)
            if (!key) return { type: "failed", error: "请输入有效的 API Key" }
            try {
              const res = await fetch(`${baseUrl}/models`, {
                headers: { authorization: `Bearer ${key}`, accept: "application/json" },
                signal: ctx?.signal ?? AbortSignal.timeout(10_000),
              })
              if (res.status === 401 || res.status === 403) {
                return { type: "failed", error: "HUBWAY 网关拒绝了该 API Key，请核对后重试" }
              }
            } catch {}
            return {
              type: "success",
              key,
              metadata: { apiKey: key },
            }
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth()
        let key = apiKeyOf(auth)
        const token = panelTokenOf(auth)
        if (!key && token) {
          const preferredKeyId = str(auth?.metadata?.apiKeyId)
          const preferredKeyName = str(auth?.metadata?.apiKeyName)
          const resolved =
            cachedKeyResolution(token, preferredKeyId, preferredKeyName) ??
            (await resolvePanelApiKey(panelBase, token, {
              autoCreate: shouldAutoCreateKey(),
              preferredKeyId,
              preferredKeyName,
            }))
          if (resolved.missingPreferred) {
            throw Object.assign(
              new Error("该 HUBWAY 账号保存的 API Key 已不存在或已禁用，请重新登录并选择其他 Key。"),
              { status: 401 },
            )
          }
          if (resolved.listError) {
            throw Object.assign(
              new Error(`读取 HUBWAY API Key 列表失败：${resolved.listError}`),
              { status: 502 },
            )
          }
          if (resolved.needsSelection) {
            throw Object.assign(
              new Error("该 HUBWAY 账号有多把可用 API Key，请重新登录并选择用于模型的 Key。"),
              { status: 401 },
            )
          }
          if (resolved.apiKey) {
            key = resolved.apiKey
            rememberKeyResolution(token, preferredKeyId, preferredKeyName, resolved)
            await persistAuth(input, auth, panelResolutionMetadata(resolved))
          }
        }
        return {
          apiKey: key,
          baseURL: baseUrl,
          async fetch(reqInput, init = {}) {
            if (!key) {
              throw Object.assign(
                new Error("该 HUBWAY 账号尚未配置 API Key，请先在面板创建 API Key 或启用自动创建。"),
                { status: 401 },
              )
            }
            return fetch(reqInput, init)
          },
        }
      },

      async usage(getAuth) {
        let auth = await getAuth()
        if (!auth) return { signIn: "expired", error: "账号未登录", windows: [] }

        const token = panelTokenOf(auth)
        if (!token) {
          if (apiKeyOf(auth)) {
            return {
              plan: "API Key",
              windows: [
                {
                  name: "网页会话",
                  display: "仅 API Key 模式（无法查询余额与自动签到）",
                  aside: true,
                },
              ],
            }
          }
          return { signIn: "expired", error: "缺少登录凭据", windows: [] }
        }

        // 账号页会反复触发 usage；60 秒内直接复用，避免每次打开都打 4 个上游接口。
        const usageCacheKey = `${userIdOf(auth) || emailOf(auth) || ""}|${token.slice(-16)}`
        const cachedUsage = usageCache.get(usageCacheKey)
        if (cachedUsage && Date.now() - cachedUsage.at < USAGE_CACHE_MS) return cachedUsage.value

        const finish = (value) => {
          usageCache.set(usageCacheKey, { at: Date.now(), value })
          return value
        }

        const querySignal = AbortSignal.timeout(7000)
        const read = (path) =>
          panelRequest(panelBase, path, { token, signal: querySignal }).catch((err) => ({
            ok: false,
            status: 0,
            message: String(err?.message ?? err),
          }))

        let [profile, overview, stats, subs] = await Promise.all([
          read("/auth/me"),
          read("/checkins/overview"),
          read("/usage/dashboard/stats"),
          read("/subscriptions/active"),
        ])

        if (profile?.status === 401 || overview?.status === 401) {
          const rt = refreshTokenOf(auth)
          if (!rt) {
            return {
              signIn: "expired",
              error: "网页会话已过期，请重新登录 HUBWAY",
              windows: [],
            }
          }
          const renewed = await refreshPanelSession(panelBase, rt, querySignal)
          if (!renewed.ok) {
            return {
              ...(renewed.expired ? { signIn: "expired" } : {}),
              error: `HUBWAY 会话续期失败：${renewed.message}`,
              windows: [],
            }
          }
          auth = await persistAuth(input, auth, {
            panelToken: renewed.accessToken,
            refreshToken: renewed.refreshToken,
            expiresAt: renewed.expiresAt,
          })
          const readNew = (path) =>
            panelRequest(panelBase, path, {
              token: renewed.accessToken,
              signal: querySignal,
            }).catch(() => null)
          ;[profile, overview, stats, subs] = await Promise.all([
            readNew("/auth/me"),
            readNew("/checkins/overview"),
            readNew("/usage/dashboard/stats"),
            readNew("/subscriptions/active"),
          ])
        }

        if (!profile?.ok && profile?.status === 401) {
          return { signIn: "expired", error: "网页会话已过期，请重新登录", windows: [] }
        }

        const user = profile?.ok ? profile.data ?? {} : {}
        const balance = Number(user.balance)
        const windows = []
        let planName = "钱包余额"

        if (Number.isFinite(balance)) {
          windows.push({
            name: "钱包余额",
            balance: Number(balance.toFixed(4)),
            unit: "USD",
            display: `${formatUsd(balance)} USD`,
            aside: true,
          })
        }

        const activeSubs = subs?.ok ? extractList(subs.data) : []
        if (activeSubs.length > 0) {
          const first = activeSubs[0]
          planName = str(first?.group?.name) || str(first?.plan_name) || "订阅套餐"
          for (const sub of activeSubs) {
            const subName = str(sub?.group?.name) || str(sub?.plan_name) || "订阅"
            const dailyLimit = Number(sub?.daily_limit ?? sub?.group?.daily_limit_usd)
            const dailyUsage = Number(sub?.daily_usage ?? sub?.daily_usage_usd ?? 0)
            if (Number.isFinite(dailyLimit) && dailyLimit > 0) {
              windows.push({
                name: `${subName} · 每日`,
                amount: dailyUsage,
                limit: dailyLimit,
                unit: "USD",
                display: `${formatUsd(dailyUsage)} / ${formatUsd(dailyLimit)}`,
              })
            }
            const monthlyLimit = Number(sub?.monthly_limit ?? sub?.group?.monthly_limit_usd)
            const monthlyUsage = Number(sub?.monthly_usage ?? sub?.monthly_usage_usd ?? 0)
            if (Number.isFinite(monthlyLimit) && monthlyLimit > 0) {
              windows.push({
                name: `${subName} · 每月`,
                amount: monthlyUsage,
                limit: monthlyLimit,
                unit: "USD",
                display: `${formatUsd(monthlyUsage)} / ${formatUsd(monthlyLimit)}`,
              })
            }
          }
        }

        if (stats?.ok && stats.data && typeof stats.data === "object") {
          const d = stats.data
          const todayCost = Number(d.today_actual_cost ?? d.today_cost ?? d.todayCost)
          const todayReqs = Number(d.today_requests ?? d.todayRequests)
          const todayTokens = Number(d.today_tokens ?? d.todayTokens)
          if (
            (Number.isFinite(todayCost) && todayCost > 0) ||
            (Number.isFinite(todayReqs) && todayReqs > 0)
          ) {
            const parts = []
            if (Number.isFinite(todayCost)) parts.push(`${formatUsd(todayCost)} USD`)
            if (Number.isFinite(todayReqs) && todayReqs > 0) parts.push(`${todayReqs} 次请求`)
            if (Number.isFinite(todayTokens) && todayTokens > 0) parts.push(`${todayTokens} tokens`)
            windows.push({ name: "今日消费", display: parts.join(" · "), aside: true })
          }
        }

        if (overview?.ok && overview.data && typeof overview.data === "object") {
          const ov = overview.data
          const today = str(ov.today) || beijingToday()
          const state = ov.state ?? {}
          const rules = ov.portal?.rules ?? {}
          if (rules.enabled !== false && state.scenario !== "paused") {
            const pending = computePendingGrants(state, today, "web", rules)
            const checkins = Array.isArray(state.checkins) ? state.checkins : []
            const monthDays = countMonthCheckins(checkins, today.slice(0, 7))
            const streak = computeStreak(checkins, today)
            const pendingCents = pending.reduce((sum, item) => sum + (Number(item.cents) || 0), 0)
            const checkedInToday = checkins.some((item) => item?.date === today)
            const resetsAt = nextBeijingMidnightIso(today)
            windows.push({
              name: "每日签到",
              display:
                checkedInToday && pending.length === 0
                  ? `今日已签到 · 本月 ${monthDays} 天 · 连续 ${streak} 天`
                  : `今日可领 ${formatUsdFromCents(pendingCents)} · 本月 ${monthDays} 天`,
              ...(resetsAt ? { resetsAt } : {}),
              aside: true,
            })
          }
        }

        return finish({
          user: str(user.email) || str(user.username) || emailOf(auth) || undefined,
          plan: planName,
          ...(Number.isFinite(balance) ? { balance: Number(balance.toFixed(4)) } : {}),
          windows,
        })
      },

      async checkin(getAuth) {
        const auth = await getAuth()
        if (!auth) return { outcome: "failed", signIn: "expired", message: "账号未登录" }

        const token = panelTokenOf(auth)
        if (!token) {
          return {
            outcome: "ineligible",
            message:
              "该账号仅配置了 API Key，没有网页会话令牌；请使用「HUBWAY 浏览器登录」或「网页令牌」登录后再签到。",
          }
        }

        let accessCheck
        let overviewWrapped
        try {
          // access 与 overview 相互独立，并行发起，省掉一次串行往返。
          ;[accessCheck, overviewWrapped] = await Promise.all([
            runWithPanelRefresh(auth, (tk) =>
              panelRequest(panelBase, "/checkins/access", { token: tk, signal: AbortSignal.timeout(8000) }),
            ),
            runWithPanelRefresh(auth, (tk) =>
              panelRequest(panelBase, "/checkins/overview", { token: tk, signal: AbortSignal.timeout(8000) }),
            ),
          ])
        } catch (err) {
          return { outcome: "failed", message: `无法连接 HUBWAY：${String(err?.message ?? err)}` }
        }

        const expiredCheck = accessCheck.expired ? accessCheck : overviewWrapped.expired ? overviewWrapped : null
        if (expiredCheck) {
          return {
            outcome: "failed",
            signIn: "expired",
            message: `网页会话已过期，请重新登录 HUBWAY${expiredCheck.refreshError ? `（${expiredCheck.refreshError}）` : ""}`,
          }
        }

        // 并行刷新时可能有两条续期各自写回，以最近一次落盘的凭据为准。
        const currentAuth = overviewWrapped.renewed ? overviewWrapped.auth : (accessCheck.auth ?? auth)
        let activeToken = overviewWrapped.renewed ? overviewWrapped.token : (accessCheck.token ?? token)

        if (accessCheck.res?.status === 404) {
          return { outcome: "inactive", message: "当前站点未启用每日签到接口" }
        }
        if (accessCheck.res?.ok && accessCheck.res.data?.visible === false) {
          return { outcome: "inactive", message: "当前账号暂未开放每日签到福利" }
        }

        const overviewRes = overviewWrapped.res

        if (!overviewRes?.ok) {
          if (overviewRes?.status === 403) {
            return { outcome: "inactive", message: overviewRes.message || "当前账号暂未开放签到福利" }
          }
          return {
            outcome: "failed",
            message: `读取签到状态失败：${overviewRes?.message || `HTTP ${overviewRes?.status ?? 0}`}`,
          }
        }

        const ov = overviewRes.data ?? {}
        const today = str(ov.today) || beijingToday()
        const state = ov.state ?? {}
        const rules = ov.portal?.rules ?? {}
        const until = nextBeijingMidnightIso(today)

        if (state.scenario === "paused" || rules.enabled === false) {
          return {
            outcome: "inactive",
            ...(until ? { until } : {}),
            message: "站点当前已暂停签到福利活动",
          }
        }

        const checkins = Array.isArray(state.checkins) ? state.checkins : []
        const grants = Array.isArray(state.grants) ? state.grants : []
        const pending = computePendingGrants(state, today, "web", rules)
        const checkedInToday = checkins.some((item) => item?.date === today)
        const visitClaimed = grants.some((item) => item?.date === today && item?.kind === "visit")
        const monthDays = countMonthCheckins(checkins, today.slice(0, 7))
        const streak = computeStreak(checkins, today)

        if ((visitClaimed || checkedInToday) && pending.length === 0) {
          return {
            outcome: "done",
            streak,
            ...(until ? { until } : {}),
            message: `今日已签到（本月已签 ${monthDays} 天，连续 ${streak} 天）`,
          }
        }

        let claimRes
        try {
          claimRes = await panelRequest(panelBase, "/checkins/claim", {
            method: "POST",
            token: activeToken,
            body: {},
            signal: AbortSignal.timeout(12_000),
          })
          if (claimRes.status === 401 && refreshTokenOf(currentAuth)) {
            const renewed = await refreshOnce(refreshTokenOf(currentAuth))
            if (!renewed.ok) {
              return {
                outcome: "failed",
                ...(renewed.expired ? { signIn: "expired" } : {}),
                message: `网页会话已过期：${renewed.message}`,
              }
            }
            await persistAuth(input, currentAuth, {
              panelToken: renewed.accessToken,
              refreshToken: renewed.refreshToken,
              expiresAt: renewed.expiresAt,
            })
            claimRes = await panelRequest(panelBase, "/checkins/claim", {
              method: "POST",
              token: renewed.accessToken,
              body: {},
              signal: AbortSignal.timeout(12_000),
            })
            activeToken = renewed.accessToken
          }
        } catch (err) {
          return { outcome: "failed", message: `提交签到失败：${String(err?.message ?? err)}` }
        }

        if (!claimRes.ok) {
          const msg = claimRes.message || `HTTP ${claimRes.status}`
          if (/already|重复|已签/i.test(msg)) {
            return {
              outcome: "done",
              streak,
              ...(until ? { until } : {}),
              message: `今日已签到（本月已签 ${monthDays} 天，连续 ${streak} 天）`,
            }
          }
          if (/turnstile|captcha|人机|验证/i.test(msg)) {
            return {
              outcome: "captcha",
              message: `需要前往 hubway.cc/daily-benefits 完成人机验证：${msg}`,
            }
          }
          if (claimRes.status === 401) {
            return { outcome: "failed", signIn: "expired", message: "网页会话已过期，请重新登录" }
          }
          if (claimRes.status === 429) {
            return {
              outcome: "failed",
              retryAt: Date.now() + 30 * 60_000,
              message: `签到请求过于频繁：${msg}`,
            }
          }
          return { outcome: "failed", message: `签到失败：${msg}` }
        }

        const claimData = claimRes.data ?? {}
        if (claimData.alreadyClaimed === true) {
          return {
            outcome: "done",
            streak,
            ...(until ? { until } : {}),
            message: `今日已签到（本月已签 ${monthDays} 天，连续 ${streak} 天）`,
          }
        }

        const awardedCents = Number(claimData.awardedCents ?? 0)
        const credit = Number.isFinite(awardedCents)
          ? Number((awardedCents / 100).toFixed(2))
          : 0

        let finalStreak = checkedInToday ? streak : streak + 1
        let finalMonthDays = checkedInToday ? monthDays : monthDays + 1
        try {
          const after = await panelRequest(panelBase, "/checkins/overview", {
            token: activeToken,
            signal: AbortSignal.timeout(3000),
          })
          if (after.ok && after.data?.state?.checkins) {
            const afterToday = str(after.data.today) || today
            finalStreak = computeStreak(after.data.state.checkins, afterToday)
            finalMonthDays = countMonthCheckins(
              after.data.state.checkins,
              afterToday.slice(0, 7),
            )
          }
        } catch {}

        return {
          outcome: "claimed",
          credit,
          streak: finalStreak,
          ...(until ? { until } : {}),
          message: `签到成功，获得 ${formatUsdFromCents(awardedCents)}（本月已签 ${finalMonthDays} 天，连续 ${finalStreak} 天）`,
        }
      },
    },

    provider: {
      models: async (info, ctx = {}) => {
        const auth = ctx.auth ?? {}
        let key = apiKeyOf(auth)
        const token = panelTokenOf(auth)
        if (!key && token) {
          const preferredKeyId = str(auth?.metadata?.apiKeyId)
          const preferredKeyName = str(auth?.metadata?.apiKeyName)
          const resolved =
            cachedKeyResolution(token, preferredKeyId, preferredKeyName) ??
            (await resolvePanelApiKey(panelBase, token, {
              autoCreate: shouldAutoCreateKey(),
              preferredKeyId,
              preferredKeyName,
              signal: ctx.signal,
            }))
          if (resolved.apiKey) {
            key = resolved.apiKey
            rememberKeyResolution(token, preferredKeyId, preferredKeyName, resolved)
          }
        }
        if (!key) return info.models

        if (modelCache.models && modelCache.key === key && Date.now() - modelCache.at < MODEL_CACHE_MS) {
          return modelCache.models
        }

        try {
          const res = await fetch(`${baseUrl}/models`, {
            headers: {
              authorization: `Bearer ${key}`,
              accept: "application/json",
            },
            signal: ctx.signal ?? AbortSignal.timeout(6_000),
          })
          if (!res.ok) return modelCache.models ?? info.models
          const payload = await res.json()
          const list = Array.isArray(payload?.data) ? payload.data : []
          if (!list.length) return modelCache.models ?? info.models

          const models = {}
          for (const row of list) {
            const id = str(row?.id)
            if (!id) continue
            models[id] = modelEntry(inferModelSpec(id, row), baseUrl)
          }
          if (!Object.keys(models).length) return modelCache.models ?? info.models
          modelCache.at = Date.now()
          modelCache.key = key
          modelCache.models = models
          return models
        } catch {
          // 网关抖动时回落到上一次成功结果，避免模型列表整块消失。
          return modelCache.models ?? info.models
        }
      },
    },
  }
}

export default HubwayPlugin


