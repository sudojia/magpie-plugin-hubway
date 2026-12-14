import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"

import * as mod from "../index.mjs"
import { HubwayPlugin, _internal } from "../index.mjs"
import {
  browserApiKeyPickerExpression,
  browserArgs,
  cdpTarget,
  chooseBrowserApiKey,
  waitForBrowserSession,
} from "../browser.mjs"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function makeMockInput(saved = []) {
  return {
    directory: ROOT,
    worktree: ROOT,
    client: {
      auth: {
        set: async ({ body }) => {
          saved.push(body)
          return { data: true }
        },
      },
    },
    magpie: {
      option: () => true,
    },
  }
}

test("manifest and module exports satisfy Agent2API / Magpie loader contract", () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"))
  assert.equal(pkg.type, "module")
  assert.equal(pkg.main, "./index.mjs")
  assert.equal(pkg.magpie.name, "HUBWAY")
  assert.ok(pkg.magpie.icon.startsWith("data:image/svg+xml;base64,"))

  const exportedFns = [...new Set(Object.values(mod).filter((v) => typeof v === "function"))]
  assert.deepEqual(exportedFns, [HubwayPlugin])
})

test("browser sign-in declares that the plugin controls the browser", async () => {
  const plugin = await HubwayPlugin(makeMockInput())
  assert.equal(plugin.auth.methods[0].type, "oauth")
  assert.equal(plugin.auth.methods[0].browserMode, "plugin")
})

test("check-in calculations match HUBWAY daily-benefits rules", () => {
  const today = "2026-12-11"
  const state = {
    scenario: "active",
    checkins: [{ date: "2026-12-05" }, { date: "2026-12-08" }, { date: "2026-12-09" }],
    grants: [],
  }
  const rules = {
    enabled: true,
    daily: 50,
    visit: 0,
    milestones: [
      { days: 7, cents: 500 },
      { days: 14, cents: 1000 },
      { days: 21, cents: 500 },
      { days: 28, cents: 2000 },
    ],
  }

  assert.equal(_internal.countMonthCheckins(state.checkins, "2026-12"), 3)
  assert.equal(_internal.computeStreak(state.checkins, today), 0)
  assert.equal(
    _internal.computeStreak([{ date: "2026-12-09" }, { date: "2026-12-10" }, { date: "2026-12-11" }], today),
    3,
  )
  assert.equal(_internal.nextBeijingMidnightIso(today), "2026-12-12T00:00:00+08:00")

  const pending = _internal.computePendingGrants(state, today, "web", rules)
  assert.equal(pending.length, 2)
  assert.equal(pending[0].kind, "daily")
  assert.equal(pending[0].cents, 50)
  assert.equal(pending[1].kind, "visit")
  assert.equal(pending[1].cents, 0)
})

test("parseTokenInput handles raw JWT, Bearer prefix, and JSON payloads", () => {
  assert.deepEqual(_internal.parseTokenInput("Bearer abc.def.ghi"), {
    accessToken: "abc.def.ghi",
    refreshToken: "",
    apiKey: "",
    expiresAt: 0,
  })
  assert.deepEqual(
    _internal.parseTokenInput(
      JSON.stringify({ auth_token: "jwt-1", refresh_token: "rt-1", token_expires_at: 1799999999000 }),
    ),
    {
      accessToken: "jwt-1",
      refreshToken: "rt-1",
      apiKey: "",
      expiresAt: 1799999999000,
    },
  )
  assert.equal(_internal.parseTokenInput("   "), null)
  assert.equal(_internal.parseTokenInput("{bad-json"), null)
})

test("web token sign-in verifies /auth/me and resolves existing API key", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    if (u.pathname === "/api/v1/auth/me") {
      return jsonResponse({ code: 0, data: { id: 42, email: "user@example.com", username: "garvey", balance: 12.5 } })
    }
    if (u.pathname === "/api/v1/keys") {
      return jsonResponse({ code: 0, data: { items: [{ id: 1, key: "sk-existing-123", group_id: 7, status: "active" }] } })
    }
    throw new Error(`Unexpected fetch: ${u.href}`)
  }

  const plugin = await HubwayPlugin(makeMockInput())
  const webMethod = plugin.auth.methods[1]
  const res = await webMethod.authorize({ accessToken: "jwt-token-1", refreshToken: "rt-1" })
  assert.equal(res.type, "success")
  assert.equal(res.key, "sk-existing-123")
  assert.equal(res.uid, "42")
  assert.equal(res.email, "user@example.com")
  assert.equal(res.name, "garvey")
  assert.equal(res.metadata.panelToken, "jwt-token-1")
  assert.equal(res.metadata.refreshToken, "rt-1")
  assert.equal(res.metadata.apiKeyId, "1")
  assert.equal(res.metadata.apiKeyName, "Key #1")
  assert.deepEqual(res.metadata.availableApiKeys, [
    { id: "1", name: "Key #1", groupId: 7, groupName: "分组 7", maskedKey: "sk-exi...-123", status: "active" },
  ])
  assert.equal(Object.hasOwn(res.metadata.availableApiKeys[0], "key"), false)
})

test("web token sign-in lists account keys and requires an explicit choice when multiple exist", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  const keys = [
    {
      id: 11,
      name: "images",
      key: "sk-images-secret-b0b3",
      group_id: 3,
      group_name: "GPT [生图-原生]",
      status: "active",
    },
    {
      id: 22,
      name: "codex",
      key: "sk-codex-secret-2a8f",
      group_id: 9,
      group_name: "GPT-0.16 [全模型满智]",
      status: "active",
    },
  ]
  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    if (u.pathname === "/api/v1/auth/me") {
      return jsonResponse({ code: 0, data: { id: 42, email: "user@example.com", username: "garvey" } })
    }
    if (u.pathname === "/api/v1/keys") return jsonResponse({ code: 0, data: { items: keys } })
    throw new Error(`Unexpected fetch: ${u.href}`)
  }

  const plugin = await HubwayPlugin(makeMockInput())
  const webMethod = plugin.auth.methods[1]
  const prompt = await webMethod.ask({ accessToken: "jwt-token-1" })
  assert.equal(prompt.key, "apiKeyId")
  assert.equal(prompt.type, "select")
  assert.deepEqual(prompt.options.map((item) => item.value), ["11", "22"])
  assert.match(prompt.options[1].label, /codex/)
  assert.match(prompt.options[1].label, /全模型满智/)
  assert.equal(prompt.default, undefined)

  const ambiguous = await webMethod.authorize({ accessToken: "jwt-token-1" })
  assert.equal(ambiguous.type, "failed")
  assert.match(ambiguous.error, /多把可用 API Key/)

  const res = await webMethod.authorize({ accessToken: "jwt-token-1", apiKeyId: "22" })
  assert.equal(res.type, "success")
  assert.equal(res.key, "sk-codex-secret-2a8f")
  assert.equal(res.metadata.apiKeyId, "22")
  assert.equal(res.metadata.apiKeyName, "codex")
  assert.equal(res.metadata.groupName, "GPT-0.16 [全模型满智]")
  assert.equal(res.metadata.availableApiKeys.length, 2)
  assert.ok(res.metadata.availableApiKeys.every((item) => !Object.hasOwn(item, "key")))
})

test("API key resolution honors a preferred name and never silently picks between multiple keys", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    if (u.pathname === "/api/v1/keys") {
      return jsonResponse({
        code: 0,
        data: {
          items: [
            { id: 1, name: "images", key: "sk-image-key-1111", group_id: 3, status: "active" },
            { id: 2, name: "codex", key: "sk-codex-key-2222", group_id: 9, status: "active" },
          ],
        },
      })
    }
    throw new Error(`Unexpected fetch: ${u.href}`)
  }

  const chosen = await _internal.resolvePanelApiKey("https://hubway.cc/api/v1", "jwt-1", {
    autoCreate: false,
    preferredKeyName: "codex",
  })
  assert.equal(chosen.apiKey, "sk-codex-key-2222")
  assert.equal(chosen.apiKeyId, "2")

  const ambiguous = await _internal.resolvePanelApiKey("https://hubway.cc/api/v1", "jwt-1", {
    autoCreate: true,
  })
  assert.equal(ambiguous.apiKey, "")
  assert.equal(ambiguous.needsSelection, true)
  assert.equal(ambiguous.usableCount, 2)
})

test("web token sign-in still succeeds when account has no usable API key/group", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    if (u.pathname === "/api/v1/auth/me") {
      return jsonResponse({ code: 0, data: { id: 88, email: "checkin@example.com", balance: 1.5 } })
    }
    if (u.pathname === "/api/v1/keys") return jsonResponse({ code: 0, data: { items: [] } })
    if (u.pathname === "/api/v1/groups/available") return jsonResponse({ code: 0, data: [] })
    throw new Error(`Unexpected fetch: ${u.href}`)
  }

  const plugin = await HubwayPlugin(makeMockInput())
  const res = await plugin.auth.methods[1].authorize({ accessToken: "jwt-only-checkin" })
  assert.equal(res.type, "success")
  assert.equal(res.key, "")
  assert.equal(res.metadata.panelToken, "jwt-only-checkin")
})

test("checkin claims daily benefit, refreshes on 401, and handles already-done / ineligible states", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  const saved = []
  const plugin = await HubwayPlugin(makeMockInput(saved))

  // 1) Ineligible without panelToken
  const rIneligible = await plugin.auth.checkin(async () => ({ type: "api", key: "sk-1" }))
  assert.equal(rIneligible.outcome, "ineligible")

  // 2) 401 -> refresh -> overview -> claim -> claimed
  let overviewCalls = 0
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url))
    const authHdr = new Headers(init?.headers).get("authorization")
    if (u.pathname === "/api/v1/checkins/access") {
      if (authHdr === "Bearer old-jwt") return jsonResponse({ message: "expired" }, 401)
      return jsonResponse({ code: 0, data: { visible: true } })
    }
    if (u.pathname === "/api/v1/auth/refresh") {
      return jsonResponse({
        code: 0,
        data: { access_token: "new-jwt", refresh_token: "new-rt", expires_in: 3600 },
      })
    }
    if (u.pathname === "/api/v1/checkins/overview") {
      overviewCalls += 1
      if (overviewCalls === 1) {
        return jsonResponse({
          code: 0,
          data: {
            today: "2026-12-11",
            state: {
              scenario: "active",
              checkins: [{ date: "2026-12-10" }],
              grants: [],
            },
            portal: { rules: { enabled: true, daily: 50, visit: 0, milestones: [] } },
          },
        })
      }
      return jsonResponse({
        code: 0,
        data: {
          today: "2026-12-11",
          state: {
            scenario: "active",
            checkins: [{ date: "2026-12-10" }, { date: "2026-12-11" }],
            grants: [{ id: "daily:2026-12-11", date: "2026-12-11", kind: "daily", cents: 50 }],
          },
          portal: { rules: { enabled: true, daily: 50, visit: 0, milestones: [] } },
        },
      })
    }
    if (u.pathname === "/api/v1/checkins/claim") {
      assert.equal(authHdr, "Bearer new-jwt")
      return jsonResponse({ code: 0, data: { alreadyClaimed: false, awardedCents: 50 } })
    }
    throw new Error(`Unexpected fetch: ${u.href}`)
  }

  const claimed = await plugin.auth.checkin(async () => ({
    type: "oauth",
    access: "sk-1",
    refresh: "old-rt",
    expires: Date.now() + 10_000,
    panelToken: "old-jwt",
    metadata: { panelToken: "old-jwt", refreshToken: "old-rt" },
  }))

  assert.equal(claimed.outcome, "claimed")
  assert.equal(claimed.credit, 0.5)
  assert.equal(claimed.streak, 2)
  assert.equal(claimed.until, "2026-12-12T00:00:00+08:00")
  assert.match(claimed.message, /\$0\.50/)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].panelToken, "new-jwt")
  assert.equal(saved[0].refresh, "new-rt")

  // 3) Already checked in today -> done
  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    if (u.pathname === "/api/v1/checkins/access") return jsonResponse({ code: 0, data: { visible: true } })
    if (u.pathname === "/api/v1/checkins/overview") {
      return jsonResponse({
        code: 0,
        data: {
          today: "2026-12-11",
          state: {
            scenario: "active",
            checkins: [{ date: "2026-12-10" }, { date: "2026-12-11" }],
            grants: [
              { id: "daily:2026-12-11", date: "2026-12-11", kind: "daily", cents: 50 },
              { id: "visit:2026-12-11", date: "2026-12-11", kind: "visit", cents: 0 },
            ],
          },
          portal: { rules: { enabled: true, daily: 50, visit: 0, milestones: [] } },
        },
      })
    }
    throw new Error(`Should not call claim when already done: ${u.href}`)
  }

  const done = await plugin.auth.checkin(async () => ({
    type: "oauth",
    access: "sk-1",
    refresh: "new-rt",
    expires: Date.now() + 10_000,
    panelToken: "new-jwt",
  }))
  assert.equal(done.outcome, "done")
  assert.equal(done.streak, 2)
})

test("usage returns numeric balance and checkin/stats windows", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    if (u.pathname === "/api/v1/auth/me") {
      return jsonResponse({ code: 0, data: { id: 7, email: "a@hubway.cc", balance: 15.25 } })
    }
    if (u.pathname === "/api/v1/checkins/overview") {
      return jsonResponse({
        code: 0,
        data: {
          today: "2026-12-11",
          state: { scenario: "active", checkins: [{ date: "2026-12-11" }], grants: [{ id: "daily:2026-12-11", date: "2026-12-11", kind: "daily", cents: 50 }, { id: "visit:2026-12-11", date: "2026-12-11", kind: "visit", cents: 0 }] },
          portal: { rules: { enabled: true, daily: 50, visit: 0, milestones: [] } },
        },
      })
    }
    if (u.pathname === "/api/v1/usage/dashboard/stats") {
      return jsonResponse({ code: 0, data: { today_actual_cost: 0.42, today_requests: 5, today_tokens: 12000 } })
    }
    if (u.pathname === "/api/v1/subscriptions/active") {
      return jsonResponse({ code: 0, data: [] })
    }
    throw new Error(`Unexpected fetch: ${u.href}`)
  }

  const plugin = await HubwayPlugin(makeMockInput())
  const usage = await plugin.auth.usage(async () => ({
    type: "oauth",
    access: "sk-1",
    refresh: "rt-1",
    expires: Date.now() + 10_000,
    panelToken: "jwt-1",
  }))

  assert.equal(usage.user, "a@hubway.cc")
  assert.equal(usage.balance, 15.25)
  assert.ok(usage.windows.some((w) => w.name === "钱包余额" && w.display === "$15.25 USD"))
  assert.ok(usage.windows.some((w) => w.name === "今日消费" && w.aside === true))
  assert.ok(usage.windows.some((w) => w.name === "每日签到" && /今日已签到/.test(w.display)))
})

test("provider.models maps live gateway models and same() deduplicates accounts", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  globalThis.fetch = async (url) => {
    assert.equal(String(url), "https://z.hubway.cc/v1/models")
    return jsonResponse({
      data: [
        { id: "gpt-5.4" },
        { id: "claude-sonnet-4-6" },
        { id: "gemini-2.5-pro" },
        { id: "deepseek-chat" },
      ],
    })
  }

  const plugin = await HubwayPlugin(makeMockInput())
  const models = await plugin.provider.models({ models: {} }, { auth: { key: "sk-test" } })
  assert.equal(models["gpt-5.4"].api.npm, "@ai-sdk/openai")
  assert.equal(models["gpt-5.4"].api.url, "https://z.hubway.cc/v1")
  assert.equal(models["claude-sonnet-4-6"].api.npm, "@ai-sdk/anthropic")
  assert.equal(models["gemini-2.5-pro"].api.npm, "@ai-sdk/google")
  assert.equal(models["gemini-2.5-pro"].api.url, "https://z.hubway.cc/v1beta")
  // 统一走 OpenAI 原生 Responses：OpenAI 系与非 OpenAI 系兜底都用 @ai-sdk/openai。
  assert.equal(models["deepseek-chat"].api.npm, "@ai-sdk/openai")
  assert.equal(models["deepseek-chat"].api.url, "https://z.hubway.cc/v1")

  assert.equal(plugin.auth.same({ uid: "10" }, { metadata: { userId: "10" } }), true)
  assert.equal(plugin.auth.same({ uid: "10" }, { uid: "11" }), false)
  assert.equal(plugin.auth.same({ email: "A@b.cc" }, { email: "a@b.cc" }), true)
})

test("browser helpers build args, match CDP target, and honor abort signal", async (t) => {
  const args = browserArgs("C:\\tmp\\prof", 9222, "https://hubway.cc/login")
  assert.ok(args.includes("--remote-debugging-port=9222"))
  assert.ok(args.includes("https://hubway.cc/login"))

  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })
  globalThis.fetch = async () =>
    jsonResponse([
      { type: "page", url: "https://challenges.cloudflare.com/", webSocketDebuggerUrl: "ws://127.0.0.1/1" },
      { type: "page", url: "https://hubway.cc/daily-benefits", webSocketDebuggerUrl: "ws://127.0.0.1/2" },
    ])
  const target = await cdpTarget(9222, ["https://hubway.cc/"])
  assert.equal(target.webSocketDebuggerUrl, "ws://127.0.0.1/2")

  let polls = 0
  const session = await waitForBrowserSession(
    async () => {
      polls += 1
      if (polls < 2) return { access: null }
      return {
        access: "jwt-cdp",
        refresh: "rt-cdp",
        user: JSON.stringify({ email: "cdp@hubway.cc" }),
        expiresAt: "1800000000000",
      }
    },
    5000,
    { pollMs: 10 },
  )
  assert.equal(session.accessToken, "jwt-cdp")
  assert.equal(session.refreshToken, "rt-cdp")
  assert.equal(session.email, "cdp@hubway.cc")

  const ac = new AbortController()
  setTimeout(() => ac.abort(), 20)
  const aborted = await waitForBrowserSession(async () => ({ access: null }), 5000, {
    pollMs: 100,
    signal: ac.signal,
  })
  assert.equal(aborted, null)
})

test("usage reuses the cached dashboard within 60s instead of re-hitting four endpoints", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  let calls = 0
  globalThis.fetch = async (url) => {
    calls += 1
    const u = new URL(String(url))
    if (u.pathname === "/api/v1/auth/me") {
      return jsonResponse({ code: 0, data: { id: 9, email: "cache@hubway.cc", balance: 3 } })
    }
    if (u.pathname === "/api/v1/checkins/overview") return jsonResponse({ code: 0, data: {} })
    if (u.pathname === "/api/v1/usage/dashboard/stats") return jsonResponse({ code: 0, data: {} })
    if (u.pathname === "/api/v1/subscriptions/active") return jsonResponse({ code: 0, data: [] })
    throw new Error(`Unexpected fetch: ${u.href}`)
  }

  const plugin = await HubwayPlugin(makeMockInput())
  const getAuth = async () => ({
    type: "oauth",
    access: "sk-cache-usage",
    refresh: "rt-cache",
    expires: 0,
    panelToken: "jwt-cache-usage",
    uid: "9",
  })

  const first = await plugin.auth.usage(getAuth)
  assert.equal(first.balance, 3)
  assert.equal(calls, 4)

  const second = await plugin.auth.usage(getAuth)
  assert.equal(second.balance, 3)
  assert.equal(calls, 4)
})

test("checkin reuses one refresh_token when parallel panel calls both 401", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  let refreshCalls = 0
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url))
    const authHdr = new Headers(init?.headers).get("authorization")
    if (u.pathname === "/api/v1/auth/refresh") {
      refreshCalls += 1
      return jsonResponse({
        code: 0,
        data: { access_token: "jwt-2", refresh_token: "rt-2", expires_in: 3600 },
      })
    }
    if (u.pathname === "/api/v1/checkins/access") {
      return authHdr === "Bearer jwt-1"
        ? jsonResponse({ message: "expired" }, 401)
        : jsonResponse({ code: 0, data: { visible: true } })
    }
    if (u.pathname === "/api/v1/checkins/overview") {
      if (authHdr === "Bearer jwt-1") return jsonResponse({ message: "expired" }, 401)
      return jsonResponse({
        code: 0,
        data: {
          today: "2026-12-11",
          state: {
            scenario: "active",
            checkins: [{ date: "2026-12-11" }],
            grants: [
              { id: "daily:2026-12-11", date: "2026-12-11", kind: "daily", cents: 50 },
              { id: "visit:2026-12-11", date: "2026-12-11", kind: "visit", cents: 0 },
            ],
          },
          portal: { rules: { enabled: true, daily: 50, visit: 0, milestones: [] } },
        },
      })
    }
    if (u.pathname === "/api/v1/checkins/claim") {
      throw new Error(`already claimed today, must not claim: ${u.href}`)
    }
    throw new Error(`Unexpected fetch: ${u.href}`)
  }

  const plugin = await HubwayPlugin(makeMockInput())
  const res = await plugin.auth.checkin(async () => ({
    type: "oauth",
    access: "sk-1",
    refresh: "rt-1",
    expires: 0,
    panelToken: "jwt-1",
  }))
  assert.equal(res.outcome, "done")
  assert.equal(refreshCalls, 1)
})

test("provider.models caches the gateway list and survives a gateway outage", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  let calls = 0
  globalThis.fetch = async (url) => {
    calls += 1
    if (calls === 1) {
      return jsonResponse({ data: [{ id: "gpt-5.4" }, { id: "deepseek-chat" }] })
    }
    throw new Error("gateway down")
  }

  const plugin = await HubwayPlugin(makeMockInput())
  const info = { models: { fallback: { id: "fallback" } } }
  const first = await plugin.provider.models(info, { auth: { key: "sk-cache" } })
  assert.equal(first["gpt-5.4"].api.npm, "@ai-sdk/openai")

  const second = await plugin.provider.models(info, { auth: { key: "sk-cache" } })
  assert.equal(calls, 1)
  assert.deepEqual(Object.keys(second).sort(), ["deepseek-chat", "gpt-5.4"])

  // 换一把 Key 会绕过缓存；网关故障时回落到上次成功的列表，而非退回硬编码模型。
  const third = await plugin.provider.models(info, { auth: { key: "sk-other" } })
  assert.equal(calls, 2)
  assert.deepEqual(Object.keys(third).sort(), ["deepseek-chat", "gpt-5.4"])

  const fourth = await plugin.provider.models(info, { auth: { key: "sk-third" } })
  assert.equal(calls, 3)
  assert.deepEqual(Object.keys(fourth).sort(), ["deepseek-chat", "gpt-5.4"])
})

test("config declares OpenAI native Responses as the provider protocol", async () => {
  const plugin = await HubwayPlugin(makeMockInput())
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider.hubway.npm, "@ai-sdk/openai")
  assert.equal(cfg.provider.hubway.api, "https://z.hubway.cc/v1")
})

test("auth.refresh renews session and marks signIn expired on 401", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    if (u.pathname === "/api/v1/auth/refresh") {
      return jsonResponse({
        code: 0,
        data: { access_token: "fresh-jwt", refresh_token: "fresh-rt", expires_in: 7200 },
      })
    }
    throw new Error(`Unexpected fetch: ${u.href}`)
  }

  const plugin = await HubwayPlugin(makeMockInput())
  const refreshed = await plugin.auth.refresh({
    type: "oauth",
    access: "sk-1",
    refresh: "old-rt",
    panelToken: "old-jwt",
    metadata: { apiKey: "sk-1" },
  })
  assert.equal(refreshed.panelToken, "fresh-jwt")
  assert.equal(refreshed.refresh, "fresh-rt")
  assert.equal(refreshed.access, "sk-1")
  assert.ok(refreshed.expires > Date.now())

  globalThis.fetch = async () => jsonResponse({ message: "invalid refresh token" }, 401)
  await assert.rejects(
    () => plugin.auth.refresh({ type: "oauth", access: "sk-1", refresh: "bad-rt", panelToken: "old-jwt" }),
    (err) => err?.signIn === "expired",
  )
})

test("auth.loader resolves missing API key from panelToken and API key method validates 401", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  const saved = []
  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    if (u.pathname === "/api/v1/keys") {
      return jsonResponse({ code: 0, data: { items: [{ id: 1, key: "sk-resolved", group_id: 2, status: "active" }] } })
    }
    if (u.pathname === "/v1/models") {
      return jsonResponse({ message: "invalid api key" }, 401)
    }
    throw new Error(`Unexpected fetch: ${u.href}`)
  }

  const plugin = await HubwayPlugin(makeMockInput(saved))
  const loaded = await plugin.auth.loader(async () => ({
    type: "oauth",
    access: "",
    refresh: "rt-1",
    expires: 0,
    panelToken: "jwt-1",
  }))
  assert.equal(loaded.apiKey, "sk-resolved")
  assert.equal(loaded.baseURL, "https://z.hubway.cc/v1")
  assert.equal(saved[0].access, "sk-resolved")

  const rejected = await plugin.auth.methods[2].authorize({ key: "sk-bad" })
  assert.equal(rejected.type, "failed")
})

test("auth.loader restores the saved key id and rejects ambiguous legacy accounts", async (t) => {
  const origFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = origFetch
  })

  const saved = []
  globalThis.fetch = async (url) => {
    const u = new URL(String(url))
    if (u.pathname === "/api/v1/keys") {
      return jsonResponse({
        code: 0,
        data: {
          items: [
            { id: 1, name: "images", key: "sk-image-key-1111", group_id: 3, status: "active" },
            { id: 2, name: "codex", key: "sk-codex-key-2222", group_id: 9, status: "active" },
          ],
        },
      })
    }
    throw new Error(`Unexpected fetch: ${u.href}`)
  }

  const plugin = await HubwayPlugin(makeMockInput(saved))
  const loaded = await plugin.auth.loader(async () => ({
    type: "oauth",
    access: "",
    refresh: "rt-2",
    expires: 0,
    panelToken: "jwt-2",
    metadata: { apiKeyId: "2" },
  }))
  assert.equal(loaded.apiKey, "sk-codex-key-2222")
  assert.equal(saved[0].access, "sk-codex-key-2222")
  assert.equal(saved[0].metadata.apiKeyId, "2")
  assert.equal(saved[0].metadata.apiKeyName, "codex")

  await assert.rejects(
    () => plugin.auth.loader(async () => ({
      type: "oauth",
      access: "",
      refresh: "rt-2",
      expires: 0,
      panelToken: "jwt-2",
    })),
    (err) => err?.status === 401 && /多把可用 API Key/.test(err.message),
  )

  await assert.rejects(
    () => plugin.auth.loader(async () => ({
      type: "oauth",
      access: "",
      refresh: "rt-2",
      expires: 0,
      panelToken: "jwt-2",
      metadata: { apiKeyId: "999" },
    })),
    (err) => err?.status === 401 && /已不存在或已禁用/.test(err.message),
  )
})

test("browser key picker displays masked keys and returns the confirmed choice", async () => {
  const keys = [
    { id: "11", name: "images", groupName: "GPT [生图]", maskedKey: "sk-ima...b0b3" },
    { id: "22", name: "codex", groupName: "GPT [全模型]", maskedKey: "sk-cod...2a8f" },
  ]
  const expression = browserApiKeyPickerExpression(keys)
  assert.doesNotThrow(() => new Function(expression))
  assert.match(expression, /选择用于 Agent2API 的 API Key/)
  assert.match(expression, /sk-cod\.\.\.2a8f/)
  assert.doesNotMatch(expression, /sk-codex-full-secret/)

  let calls = 0
  const chosen = await chooseBrowserApiKey(
    async () => {
      calls += 1
      return calls === 1
        ? { selected: "22", confirmed: false, visible: true }
        : { selected: "22", confirmed: true, visible: true }
    },
    keys,
    1000,
    { pollMs: 1, emptyGraceMs: 100 },
  )
  assert.equal(chosen, "22")
  assert.equal(calls, 2)

  const single = await chooseBrowserApiKey(async () => {
    throw new Error("single-key selection should not touch the page")
  }, [keys[1]], 1000)
  assert.equal(single, "22")
})
