// 浏览器集成登录：拉起独立临时配置目录的 Chrome / Edge，通过 CDP 读取 HUBWAY 登录后的 localStorage 会话。
//
// HUBWAY 登录页（https://hubway.cc/login）启用了 Cloudflare Turnstile 人机校验，
// 无头脚本无法直接提交账号密码登录；通过本地浏览器由用户完成登录（含 OAuth / 2FA），
// 插件安全读取本地回环调试端口的 localStorage 凭据后立即关闭临时浏览器并清理目录。

import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

const activeBrowsers = new Set()
process.once("exit", () => {
  for (const child of activeBrowsers) {
    try {
      child.kill("SIGKILL")
    } catch {}
  }
})

export function browserArgs(profileDir, port, url) {
  return [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-background-mode",
    "--new-window",
    url,
  ]
}

export function browserProfileDir(env = process.env, platform = process.platform) {
  if (env.HUBWAY_PROFILE) return env.HUBWAY_PROFILE
  if (platform === "win32") {
    return join(env.LOCALAPPDATA || env.APPDATA || tmpdir(), "magpie", "hubway-browser")
  }
  return join(
    env.XDG_CONFIG_HOME || join(env.HOME || tmpdir(), ".config"),
    "magpie",
    "hubway-browser",
  )
}

export function findBrowser(platform = process.platform, env = process.env) {
  for (const key of ["HUBWAY_BROWSER", "MAGPIE_BROWSER"]) {
    const custom = env[key]
    if (custom && existsSync(custom)) return custom
  }
  const home = env.HOME || ""
  const candidates =
    platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
          join(home, "Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
        ]
      : platform === "win32"
        ? [
            join(env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
            join(env["PROGRAMFILES(X86)"] || "", "Google/Chrome/Application/chrome.exe"),
            join(env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
            join(env.PROGRAMFILES || "", "Microsoft/Edge/Application/msedge.exe"),
            join(env["PROGRAMFILES(X86)"] || "", "Microsoft/Edge/Application/msedge.exe"),
            join(env.LOCALAPPDATA || "", "Microsoft/Edge/Application/msedge.exe"),
            join(env.PROGRAMFILES || "", "BraveSoftware/Brave-Browser/Application/brave.exe"),
            join(env.LOCALAPPDATA || "", "BraveSoftware/Brave-Browser/Application/brave.exe"),
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/microsoft-edge",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
            "/usr/bin/brave-browser",
          ]
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? ""
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

export async function cdpTarget(port, targetPrefixes) {
  const prefixes = Array.isArray(targetPrefixes) ? targetPrefixes : [targetPrefixes]
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!res.ok) return null
    const list = await res.json()
    if (!Array.isArray(list)) return null
    return (
      list.find(
        (target) =>
          target?.type === "page" &&
          typeof target.url === "string" &&
          prefixes.some((prefix) => target.url.startsWith(prefix)) &&
          target.webSocketDebuggerUrl,
      ) ?? null
    )
  } catch {
    return null
  }
}

export function cdpEvaluate(
  webSocketUrl,
  expression,
  timeout = 3000,
  WebSocketImpl = globalThis.WebSocket,
) {
  return new Promise((resolve, reject) => {
    let ws
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws?.close()
      } catch {}
      fn(value)
    }

    try {
      ws = new WebSocketImpl(webSocketUrl)
    } catch (error) {
      reject(error)
      return
    }

    const timer = setTimeout(() => {
      finish(reject, new Error("CDP evaluation timed out"))
    }, timeout)

    ws.onopen = () => {
      try {
        ws.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: { expression, returnByValue: true },
          }),
        )
      } catch (error) {
        finish(reject, error)
      }
    }

    ws.onerror = () => {
      finish(reject, new Error("CDP connection failed"))
    }

    ws.onmessage = async (event) => {
      let raw = event?.data
      if (raw && typeof raw !== "string") {
        if (typeof raw.text === "function") raw = await raw.text()
        else raw = Buffer.from(raw).toString("utf8")
      }
      let message
      try {
        message = JSON.parse(String(raw ?? ""))
      } catch {
        return
      }
      if (message?.id !== 1) return
      if (message.error) {
        finish(reject, new Error(message.error.message || "CDP error"))
        return
      }
      const details = message.result?.exceptionDetails
      if (details) {
        const text =
          details.exception?.description ||
          details.exception?.value ||
          details.text ||
          "CDP evaluation failed"
        finish(reject, Object.assign(new Error(String(text)), { fatal: true }))
        return
      }
      finish(resolve, message.result?.result?.value)
    }
  })
}

export function browserApiKeyPickerExpression(keys) {
  const choices = (Array.isArray(keys) ? keys : []).map((item, index) => ({
    value: String(item?.id || item?.name || `key-${index + 1}`),
    name: String(item?.name || `Key ${index + 1}`),
    groupName: String(item?.groupName || ""),
    maskedKey: String(item?.maskedKey || ""),
  }))
  return `(() => {
    const rootId = "__magpie_hubway_key_picker__";
    const choices = ${JSON.stringify(choices)};
    let root = document.getElementById(rootId);
    if (!root) {
      root = document.createElement("div");
      root.id = rootId;
      root.setAttribute("role", "dialog");
      root.setAttribute("aria-modal", "true");
      Object.assign(root.style, {
        position: "fixed", inset: "0", zIndex: "2147483647", display: "flex",
        alignItems: "center", justifyContent: "center", padding: "24px",
        background: "rgba(3, 10, 16, 0.84)", backdropFilter: "blur(8px)",
        fontFamily: "Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
      });
      const card = document.createElement("div");
      Object.assign(card.style, {
        width: "min(640px, calc(100vw - 32px))", maxHeight: "min(720px, calc(100vh - 48px))",
        overflow: "auto", boxSizing: "border-box", padding: "24px", color: "#f4fbff",
        background: "linear-gradient(145deg, #102029 0%, #071117 100%)",
        border: "1px solid rgba(95, 234, 212, 0.32)", borderRadius: "20px",
        boxShadow: "0 28px 90px rgba(0, 0, 0, 0.5), inset 0 1px 0 rgba(255,255,255,0.06)"
      });
      const title = document.createElement("div");
      title.textContent = "选择用于 Agent2API 的 API Key";
      Object.assign(title.style, { fontSize: "22px", fontWeight: "750", letterSpacing: "-0.02em" });
      const hint = document.createElement("div");
      hint.textContent = "请选择具备模型访问权限的 Key。通常应选择“全模型”分组；生图或专用分组可能无法获取模型列表。";
      Object.assign(hint.style, { marginTop: "8px", marginBottom: "18px", color: "#9db4bf", fontSize: "13px", lineHeight: "1.55" });
      const list = document.createElement("div");
      Object.assign(list.style, { display: "grid", gap: "10px" });
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.textContent = "使用选中的 API Key";
      Object.assign(confirm.style, {
        width: "100%", marginTop: "18px", padding: "13px 16px", border: "0", borderRadius: "12px",
        color: "#04211c", background: "linear-gradient(135deg, #5eead4, #2dd4bf)", fontSize: "14px",
        fontWeight: "750", cursor: "pointer", opacity: "0.45"
      });
      confirm.disabled = true;
      const footer = document.createElement("div");
      footer.textContent = "插件只会保存选中的 Key，完整 Key 不会出现在账号备注或日志中。";
      Object.assign(footer.style, { marginTop: "12px", color: "#718892", fontSize: "11.5px", lineHeight: "1.5" });

      function applyChoice(value) {
        window.__magpieHubwayKeyChoice = value;
        for (const row of list.querySelectorAll("[data-magpie-key-choice]")) {
          const active = row.getAttribute("data-magpie-key-choice") === value;
          row.style.borderColor = active ? "#5eead4" : "rgba(126, 161, 174, 0.24)";
          row.style.background = active ? "rgba(45, 212, 191, 0.13)" : "rgba(255, 255, 255, 0.035)";
          row.style.boxShadow = active ? "0 0 0 1px rgba(94, 234, 212, 0.25)" : "none";
        }
        confirm.disabled = false;
        confirm.style.opacity = "1";
      }

      for (const choice of choices) {
        const row = document.createElement("button");
        row.type = "button";
        row.setAttribute("data-magpie-key-choice", choice.value);
        Object.assign(row.style, {
          width: "100%", padding: "14px 16px", boxSizing: "border-box", textAlign: "left",
          color: "#f4fbff", background: "rgba(255, 255, 255, 0.035)", cursor: "pointer",
          border: "1px solid rgba(126, 161, 174, 0.24)", borderRadius: "12px"
        });
        const name = document.createElement("div");
        name.textContent = choice.name;
        Object.assign(name.style, { fontSize: "15px", fontWeight: "700", marginBottom: "4px" });
        const meta = document.createElement("div");
        meta.textContent = [choice.groupName, choice.maskedKey].filter(Boolean).join(" · ");
        Object.assign(meta.style, { color: "#8fd8cd", fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: "12px", lineHeight: "1.5" });
        row.append(name, meta);
        row.addEventListener("click", () => applyChoice(choice.value));
        list.append(row);
      }
      confirm.addEventListener("click", () => {
        if (window.__magpieHubwayKeyChoice) window.__magpieHubwayKeyConfirmed = true;
      });
      card.append(title, hint, list, confirm, footer);
      root.append(card);
      document.documentElement.append(root);
      const previous = String(window.__magpieHubwayKeyChoice || "");
      if (choices.some(choice => choice.value === previous)) applyChoice(previous);
    }
    const selected = String(window.__magpieHubwayKeyChoice || "");
    const valid = choices.some(choice => choice.value === selected);
    return {
      selected: valid ? selected : "",
      confirmed: valid && window.__magpieHubwayKeyConfirmed === true,
      visible: Boolean(document.getElementById(rootId)),
      count: choices.length
    };
  })()`
}

export async function chooseBrowserApiKey(
  evaluate,
  keys,
  timeoutMs,
  { pollMs = 500, emptyGraceMs = 15_000, signal } = {},
) {
  const choices = (Array.isArray(keys) ? keys : []).filter((item) => item?.id || item?.name)
  if (!choices.length) return null
  if (choices.length === 1) return String(choices[0].id || choices[0].name)
  const expression = browserApiKeyPickerExpression(choices)
  const deadline = Date.now() + timeoutMs
  const emptyDeadline = Math.max(emptyGraceMs, pollMs * 4)
  let emptySince = Date.now()
  while (Date.now() < deadline && !signal?.aborted) {
    try {
      const value = await evaluate(expression)
      if (value) {
        emptySince = 0
        if (value.confirmed && value.selected) return value.selected
      } else if (!emptySince) {
        emptySince = Date.now()
      }
      if (emptySince && Date.now() - emptySince >= emptyDeadline) return null
    } catch {}
    await sleep(pollMs, signal)
  }
  return null
}

export function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs)
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

const READ_SESSION_EXPR = `(() => {
  try {
    return {
      access: localStorage.getItem("auth_token"),
      refresh: localStorage.getItem("refresh_token"),
      user: localStorage.getItem("auth_user"),
      expiresAt: localStorage.getItem("token_expires_at")
    };
  } catch (e) {
    return { error: String(e && e.message || e) };
  }
})()`

export async function waitForBrowserSession(
  evaluate,
  timeoutMs,
  { isActive = () => true, pollMs = 750, fatalGraceMs = 4000, signal } = {},
) {
  const deadline = Date.now() + timeoutMs
  let lastFatalText = ""
  let fatalSince = 0

  while (Date.now() < deadline && isActive() && !signal?.aborted) {
    try {
      const value = await evaluate(READ_SESSION_EXPR)
      const access = typeof value?.access === "string" ? value.access.trim() : ""
      if (access) {
        let user = null
        try {
          user = value?.user ? JSON.parse(String(value.user)) : null
        } catch {}
        const expiresAt = Number(value?.expiresAt)
        return {
          accessToken: access,
          refreshToken: typeof value?.refresh === "string" ? value.refresh.trim() : "",
          user: user && typeof user === "object" ? user : null,
          email: typeof user?.email === "string" ? user.email.trim() : undefined,
          expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : 0,
        }
      }
      lastFatalText = ""
      fatalSince = 0
    } catch (error) {
      if (signal?.aborted) break
      if (error?.fatal) {
        const text = String(error.message ?? error)
        const now = Date.now()
        if (text !== lastFatalText) {
          lastFatalText = text
          fatalSince = now
        } else if (now - fatalSince >= fatalGraceMs) {
          throw error
        }
      }
    }
    await sleep(pollMs, signal)
  }
  if (signal?.aborted) return null
  if (lastFatalText) throw new Error(lastFatalText)
  return null
}

export async function openBrowserSession(
  url,
  {
    targetPrefix = ["https://hubway.cc/", "https://www.hubway.cc/"],
    profileDir: profileRoot = browserProfileDir(),
  } = {},
) {
  const browser = findBrowser()
  if (!browser) {
    throw new Error(
      "未找到 Chrome / Edge 浏览器；请设置环境变量 HUBWAY_BROWSER 或改用「网页令牌」方式登录",
    )
  }

  const port = await freePort()
  mkdirSync(profileRoot, { recursive: true, mode: 0o700 })
  const profileDir = mkdtempSync(join(profileRoot, "login-"))
  try {
    chmodSync(profileDir, 0o700)
  } catch {}

  const child = spawn(browser, browserArgs(profileDir, port, url), {
    stdio: "ignore",
    detached: false,
  })
  activeBrowsers.add(child)

  let closed = false
  let exited = false
  let spawnError = ""
  child.once("error", (error) => {
    spawnError = String(error?.message ?? error)
    exited = true
  })
  child.once("exit", () => {
    exited = true
  })

  let closing = null
  const session = {
    profilePath: profileDir,
    close,
    async evaluate(expression) {
      const target = await cdpTarget(port, targetPrefix)
      if (!target?.webSocketDebuggerUrl) return null
      return await cdpEvaluate(target.webSocketDebuggerUrl, expression)
    },
    async session(timeoutMs, signal) {
      const onAbort = () => {
        void close()
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      try {
        const found = await waitForBrowserSession(
          (expression) => session.evaluate(expression),
          timeoutMs,
          { isActive: () => !closed && !exited, signal },
        )
        if (spawnError) throw new Error(`启动浏览器失败：${spawnError}`)
        return found
      } finally {
        signal?.removeEventListener("abort", onAbort)
      }
    },
  }

  function close() {
    if (closing) return closing
    closed = true
    closing = (async () => {
      activeBrowsers.delete(child)
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32" && child.pid) {
          try {
            spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              detached: false,
            })
          } catch {}
        }
        try {
          child.kill("SIGTERM")
        } catch {}
        await waitForExit(child, 2000)
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL")
        } catch {}
        await waitForExit(child, 1000)
      }
      try {
        await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch {}
    })()
    return closing
  }

  return session
}
