import { execFile } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { sanitizeSensitiveText } from "../agents/store.js";
import { listAllCodexRolloutFiles } from "./session-index.js";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const DEFAULT_PROBE_TIMEOUT_MS = 3500;
export const DEFAULT_QUOTA_CACHE_TTL_MS = 120_000;
export const DEFAULT_QUOTA_REFRESH_INTERVAL_MS = 120_000;
export const DEFAULT_ENGINE_QUOTA_TIMEOUT_MS = 6_000;
export const DEFAULT_AGENT_LIST_QUOTA_WAIT_MS = 3_000;

let cachedSqliteModule;
function getSqliteSync() {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  try {
    cachedSqliteModule = require("node:sqlite");
  } catch {
    cachedSqliteModule = null;
  }
  return cachedSqliteModule;
}

function hasNonEmptyString(val) {
  return typeof val === "string" && val.trim().length > 0;
}

function resolveUserPath(rawPath, homeDir) {
  const clean = String(rawPath || "").trim();
  if (!clean) return "";
  if (clean === "~") return homeDir;
  if (clean.startsWith("~/") || clean.startsWith("~\\")) {
    return path.join(homeDir, clean.slice(2));
  }
  return path.isAbsolute(clean) ? clean : path.resolve(homeDir, clean);
}

function readTextSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return "";
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

export function stripJsoncComments(raw) {
  const src = String(raw || "");
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n" && src[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  // Remove trailing commas outside strings
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k += 1;
      if (out[k] === "}" || out[k] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }
  return cleaned;
}

function readJsonSafe(filePath, { jsonc = false } = {}) {
  const txt = readTextSafe(filePath);
  if (!txt) return null;
  try {
    return JSON.parse(jsonc ? stripJsoncComments(txt) : txt);
  } catch {
    return null;
  }
}

export function sanitizeQuotaText(raw, maxLen = 160) {
  let txt = String(raw || "").trim();
  if (!txt) return "";
  txt = sanitizeSensitiveText(txt);
  txt = txt.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._\-+=]+/gi, "$1 [REDACTED]");
  txt = txt.replace(/\b(sk|rk|pk|ghp|gho|zhipu|glm)-[A-Za-z0-9._\-]{8,}\b/gi, "[REDACTED]");
  txt = txt.replace(/([?&](?:api_?key|token|key|secret|auth)=)[^&\s]+/gi, "$1[REDACTED]");
  txt = txt.replace(/\b[A-Za-z0-9]{16,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  return txt.slice(0, maxLen);
}

function extractSafeHost(rawUrl) {
  const clean = String(rawUrl || "").trim();
  if (!clean) return "";
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return parsed.hostname || "";
  } catch {
    return "";
  }
}

function hasSecretValue(val) {
  if (typeof val === "string") return val.trim().length > 0;
  if (!val || typeof val !== "object") return false;
  if (Array.isArray(val)) return val.some((item) => hasSecretValue(item));
  return Object.values(val).some((item) => hasSecretValue(item));
}

function isEncryptedSecret(val) {
  return typeof val === "string" && /^enc:/i.test(val.trim());
}

function extractPlainSecret(obj) {
  if (!obj || typeof obj !== "object") return "";
  for (const field of ["apiKey", "api_key", "key", "token", "accessToken", "access_token", "authToken", "access"]) {
    const v = obj[field];
    if (typeof v === "string" && v.trim() && !isEncryptedSecret(v)) {
      return v.trim();
    }
  }
  return "";
}

function extractCredentialFromAny(val) {
  if (typeof val === "string") {
    const clean = val.trim();
    if (!clean) return { hasCredential: false, encrypted: false, plainKey: "", authKind: "none" };
    if (isEncryptedSecret(clean)) {
      return { hasCredential: true, encrypted: true, plainKey: "", authKind: "oauth" };
    }
    return { hasCredential: true, encrypted: false, plainKey: clean, authKind: "api_key" };
  }
  if (!val || typeof val !== "object") {
    return { hasCredential: false, encrypted: false, plainKey: "", authKind: "none" };
  }
  const typeLower = String(val.type || "").trim().toLowerCase();
  const plain = extractPlainSecret(val);
  if (plain) {
    return {
      hasCredential: true,
      encrypted: false,
      plainKey: plain,
      authKind: typeLower === "oauth" ? "oauth" : "api_key",
    };
  }
  if (hasSecretValue(val)) {
    return {
      hasCredential: true,
      encrypted: true,
      plainKey: "",
      authKind: typeLower === "oauth" ? "oauth" : "api_key",
    };
  }
  return { hasCredential: false, encrypted: false, plainKey: "", authKind: "none" };
}

async function fetchJsonWithTimeout(url, { headers = {}, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, fetchFn = globalThis.fetch } = {}) {
  if (typeof fetchFn !== "function") {
    return { ok: false, errorCode: "no_fetch", status: 0, data: null };
  }
  const ctrl = new AbortController();
  let timer = null;
  try {
    const fetchPromise = Promise.resolve(
      fetchFn(url, {
        method: "GET",
        headers,
        signal: ctrl.signal,
      })
    );
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try {
          ctrl.abort();
        } catch {}
        const err = new Error("timeout");
        err.name = "TimeoutError";
        reject(err);
      }, timeoutMs);
    });
    const res = await Promise.race([fetchPromise, timeoutPromise]);
    const status = Number(res?.status || 0);
    let data = null;
    if (typeof res?.json === "function") {
      try {
        data = await res.json();
      } catch {
        data = null;
      }
    } else if (typeof res?.text === "function") {
      try {
        data = JSON.parse(await res.text());
      } catch {
        data = null;
      }
    }
    if (!res?.ok) {
      if (status === 401 || status === 403) {
        return { ok: false, errorCode: "auth_failed", status, data };
      }
      return { ok: false, errorCode: "http_error", status, data };
    }
    return { ok: true, errorCode: "", status, data };
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError" || /timeout|aborted/i.test(String(err?.message || ""))) {
      return { ok: false, errorCode: "timeout", status: 0, data: null };
    }
    return { ok: false, errorCode: "network_error", status: 0, data: null, errorDetail: sanitizeQuotaText(err?.message || "") };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function formatBigModelWindowLabel(limitItem) {
  const type = String(limitItem?.type || "").toUpperCase();
  const unit = Number(limitItem?.unit || 0);
  const num = Number(limitItem?.number || 0);
  if (type === "TIME_LIMIT") {
    return "MCP";
  }
  if (unit === 3 && num > 0) return `${num}h`;
  if (unit === 4 && num > 0) return `${num}d`;
  if (unit === 5 && num > 0) return `${num}mo`;
  if (unit === 6 && num > 0) return `${num}w`;
  if (unit === 2 && num > 0) return `${num}m`;
  return type === "TOKENS_LIMIT" ? "Token" : "Quota";
}

function parseBigModelQuotaResponse(payload) {
  if (!payload || typeof payload !== "object") return null;
  const code = Number(payload.code);
  if (Number.isFinite(code) && code !== 200 && code !== 0 && payload.success !== true) {
    return null;
  }
  const data = payload.data && typeof payload.data === "object" ? payload.data : null;
  const limits = Array.isArray(data?.limits) ? data.limits : [];
  if (limits.length === 0) return null;

  const buckets = [];
  for (let i = 0; i < limits.length; i += 1) {
    const item = limits[i];
    if (!item || typeof item !== "object") continue;
    const rawPct = Number(item.percentage);
    const hasPct = Number.isFinite(rawPct);
    const usedPercent = hasPct
      ? Math.max(0, Math.min(100, Math.round(rawPct * 10) / 10))
      : Number(item.usage) > 0 && Number.isFinite(Number(item.currentValue))
      ? Math.max(0, Math.min(100, Math.round((Number(item.currentValue) / Number(item.usage)) * 1000) / 10))
      : null;
    if (usedPercent === null) continue;
    const remainingPercent = Math.max(0, Math.min(100, Math.round((100 - usedPercent) * 10) / 10));
    const resetMs = Number(item.nextResetTime || 0);
    const resetAt = Number.isFinite(resetMs) && resetMs > 0 ? new Date(resetMs).toISOString() : "";
    const windowLabel = formatBigModelWindowLabel(item);
    const isMcp = String(item.type || "").toUpperCase() === "TIME_LIMIT";
    buckets.push({
      id: `bm-${String(item.type || i).toLowerCase()}-${i}`,
      window: isMcp && Number(item.usage) > 0 ? `MCP (${Number(item.currentValue) || 0}/${Number(item.usage)})` : windowLabel,
      label: windowLabel,
      usedPercent,
      remainingPercent,
      resetAt,
      ...(Number.isFinite(Number(item.usage)) && Number(item.usage) > 0
        ? {
            limit: Number(item.usage),
            used: Number(item.currentValue) || 0,
            remaining: Number.isFinite(Number(item.remaining)) ? Number(item.remaining) : Math.max(0, Number(item.usage) - (Number(item.currentValue) || 0)),
          }
        : {}),
    });
  }

  if (buckets.length === 0) return null;
  const level = String(data?.level || "").trim();
  const summaryParts = buckets.map((b) =>
    b.limit > 0 && b.label === "MCP"
      ? `MCP ${b.remaining}/${b.limit}`
      : `${b.label} ${b.remainingPercent}%`
  );
  return {
    level,
    buckets,
    quotaText: summaryParts.join(" · "),
  };
}

function parseBigModelSubscription(payload) {
  if (!payload || typeof payload !== "object") return "";
  const list = Array.isArray(payload.data) ? payload.data : [];
  const active = list.find((item) => item && String(item.status || "").toUpperCase() === "VALID") || list[0];
  if (!active || typeof active !== "object") return "";
  return String(active.productName || active.productBigTitle || "").trim();
}

function classifyProviderProbeKind({ providerId = "", host = "", baseUrl = "", name = "" } = {}) {
  const idLow = String(providerId || "").toLowerCase();
  const hostLow = String(host || "").toLowerCase();
  const urlLow = String(baseUrl || "").toLowerCase();
  const nameLow = String(name || "").toLowerCase();

  if (
    hostLow === "open.bigmodel.cn" ||
    hostLow === "bigmodel.cn" ||
    hostLow === "api.z.ai" ||
    hostLow === "z.ai" ||
    /bigmodel-coding-plan|zai-coding-plan|zhipuai-coding-plan|zai-coding/.test(idLow)
  ) {
    const isZai = hostLow.includes("z.ai") || (/^builtin:zai|^zai(-|$)/.test(idLow) && !hostLow.includes("bigmodel.cn"));
    return {
      kind: "bigmodel_coding_plan",
      origin: isZai ? "https://api.z.ai" : "https://open.bigmodel.cn",
    };
  }
  if (hostLow === "openrouter.ai" || idLow === "openrouter") {
    return { kind: "openrouter", origin: "https://openrouter.ai" };
  }
  if (hostLow === "api.deepseek.com" || (/^deepseek/.test(idLow) && (!hostLow || hostLow.includes("deepseek.com")))) {
    return { kind: "deepseek", origin: "https://api.deepseek.com" };
  }
  if (hostLow === "api.siliconflow.cn" || hostLow === "api.siliconflow.com" || /^siliconflow/.test(idLow)) {
    return {
      kind: "siliconflow",
      origin: hostLow.includes("siliconflow.com") ? "https://api.siliconflow.com" : "https://api.siliconflow.cn",
    };
  }
  if (
    (hostLow === "api.moonshot.cn" || hostLow === "api.moonshot.ai" || /^moonshot/.test(idLow)) &&
    !urlLow.includes("kimi.com") &&
    !urlLow.includes("kimi.ai") &&
    !nameLow.includes("kimi code")
  ) {
    return {
      kind: "moonshot",
      origin: hostLow.includes("moonshot.ai") ? "https://api.moonshot.ai" : "https://api.moonshot.cn",
    };
  }
  return null;
}

function formatMoney(val, currency = "CNY") {
  const num = Number(val);
  if (!Number.isFinite(num)) return "";
  const cur = String(currency || "").toUpperCase();
  const rounded = Math.round(num * 100) / 100;
  const formatted = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2);
  if (cur === "USD" || cur === "$") return `$${formatted}`;
  if (cur === "CNY" || cur === "RMB" || cur === "¥") return `¥${formatted}`;
  return cur ? `${formatted} ${cur}` : formatted;
}

function extractLocalConfiguredQuota(obj) {
  if (!obj || typeof obj !== "object") return null;
  const q = obj.quota || obj.balanceInfo || obj.balance || null;
  if (typeof q === "number" && Number.isFinite(q)) {
    return {
      quotaStatus: "ok",
      quotaText: formatMoney(q, obj.currency || "USD"),
      balance: { amount: q, currency: String(obj.currency || "USD").toUpperCase() },
      buckets: [],
    };
  }
  if (q && typeof q === "object") {
    const rem = Number(q.remaining ?? q.limit_remaining ?? q.available);
    const lim = Number(q.limit ?? q.total);
    if (Number.isFinite(rem) && Number.isFinite(lim) && lim > 0) {
      const remainingPercent = Math.max(0, Math.min(100, Math.round((rem / lim) * 1000) / 10));
      return {
        quotaStatus: "ok",
        quotaText: `${remainingPercent}% (${rem}/${lim})`,
        buckets: [
          {
            id: "local-configured",
            window: String(q.window || q.unit || "Quota"),
            remainingPercent,
            usedPercent: Math.round((100 - remainingPercent) * 10) / 10,
            resetAt: String(q.resetAt || ""),
          },
        ],
      };
    }
    const bal = Number(q.balance ?? q.amount);
    if (Number.isFinite(bal)) {
      const cur = String(q.currency || "USD").toUpperCase();
      return {
        quotaStatus: "ok",
        quotaText: formatMoney(bal, cur),
        balance: { amount: bal, currency: cur },
        buckets: [],
      };
    }
  }
  return null;
}

async function probeKnownProviderQuota({
  probeSpec,
  apiKey,
  includeSubscription = false,
  fetchFn = globalThis.fetch,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
}) {
  if (!probeSpec || !apiKey) return { quotaStatus: "not_exposed", buckets: [], quotaText: "" };

  if (probeSpec.kind === "bigmodel_coding_plan") {
    const headers = { Authorization: apiKey };
    const reqs = [
      fetchJsonWithTimeout(`${probeSpec.origin}/api/monitor/usage/quota/limit`, { headers, timeoutMs, fetchFn }),
    ];
    if (includeSubscription) {
      reqs.push(
        fetchJsonWithTimeout(`${probeSpec.origin}/api/biz/subscription/list`, { headers, timeoutMs, fetchFn })
      );
    }
    const [limitRes, subRes] = await Promise.all(reqs);
    if (!limitRes.ok) {
      return {
        quotaStatus: "error",
        errorCode: limitRes.errorCode,
        httpStatus: limitRes.status,
        error: limitRes.errorDetail || "",
        buckets: [],
        quotaText: "",
      };
    }
    const parsed = parseBigModelQuotaResponse(limitRes.data);
    const planName = subRes?.ok ? parseBigModelSubscription(subRes.data) : "";
    if (!parsed) {
      return {
        quotaStatus: "not_exposed",
        buckets: [],
        quotaText: "",
        planType: planName,
      };
    }
    return {
      quotaStatus: "ok",
      buckets: parsed.buckets,
      quotaText: parsed.quotaText,
      planType: planName || (parsed.level ? `Coding ${parsed.level.charAt(0).toUpperCase()}${parsed.level.slice(1)}` : ""),
    };
  }

  if (probeSpec.kind === "openrouter") {
    const res = await fetchJsonWithTimeout(`${probeSpec.origin}/api/v1/key`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs,
      fetchFn,
    });
    if (!res.ok) {
      return { quotaStatus: "error", errorCode: res.errorCode, httpStatus: res.status, buckets: [], quotaText: "" };
    }
    const d = res.data?.data && typeof res.data.data === "object" ? res.data.data : res.data;
    const limit = d?.limit !== null && d?.limit !== undefined && Number.isFinite(Number(d.limit)) ? Number(d.limit) : null;
    const rem = d?.limit_remaining !== null && d?.limit_remaining !== undefined && Number.isFinite(Number(d.limit_remaining)) ? Number(d.limit_remaining) : null;
    const usage = Number.isFinite(Number(d?.usage)) ? Number(d.usage) : null;
    const buckets = [];
    let quotaText = "";
    if (limit !== null && limit > 0 && rem !== null) {
      const remPct = Math.max(0, Math.min(100, Math.round((rem / limit) * 1000) / 10));
      buckets.push({
        id: "openrouter-key",
        window: String(d.limit_reset || "Credit"),
        remainingPercent: remPct,
        usedPercent: Math.round((100 - remPct) * 10) / 10,
        resetAt: "",
      });
      quotaText = `${formatMoney(rem, "USD")} / ${formatMoney(limit, "USD")}`;
    } else if (rem !== null) {
      quotaText = formatMoney(rem, "USD");
    } else if (usage !== null) {
      quotaText = `used ${formatMoney(usage, "USD")}`;
    }
    if (!quotaText) {
      return { quotaStatus: "not_exposed", buckets: [], quotaText: "" };
    }
    return {
      quotaStatus: "ok",
      buckets,
      quotaText,
      ...(rem !== null ? { balance: { amount: rem, currency: "USD" } } : {}),
    };
  }

  if (probeSpec.kind === "deepseek") {
    const res = await fetchJsonWithTimeout(`${probeSpec.origin}/user/balance`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs,
      fetchFn,
    });
    if (!res.ok) {
      return { quotaStatus: "error", errorCode: res.errorCode, httpStatus: res.status, buckets: [], quotaText: "" };
    }
    const infos = Array.isArray(res.data?.balance_infos) ? res.data.balance_infos : [];
    const primary = infos.find((x) => x?.currency === "CNY") || infos.find((x) => x?.currency === "USD") || infos[0];
    const amt = Number(primary?.total_balance);
    if (!primary || !Number.isFinite(amt)) {
      return { quotaStatus: "not_exposed", buckets: [], quotaText: "" };
    }
    const cur = String(primary.currency || "CNY").toUpperCase();
    return {
      quotaStatus: "ok",
      buckets: [],
      quotaText: formatMoney(amt, cur),
      balance: { amount: amt, currency: cur },
    };
  }

  if (probeSpec.kind === "siliconflow") {
    const res = await fetchJsonWithTimeout(`${probeSpec.origin}/v1/user/info`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs,
      fetchFn,
    });
    if (!res.ok) {
      return { quotaStatus: "error", errorCode: res.errorCode, httpStatus: res.status, buckets: [], quotaText: "" };
    }
    const d = res.data?.data && typeof res.data.data === "object" ? res.data.data : null;
    const rawBal = d?.totalBalance ?? d?.balance;
    const amt = Number(rawBal);
    if (!Number.isFinite(amt)) {
      return { quotaStatus: "not_exposed", buckets: [], quotaText: "" };
    }
    return {
      quotaStatus: "ok",
      buckets: [],
      quotaText: formatMoney(amt, "CNY"),
      balance: { amount: amt, currency: "CNY" },
    };
  }

  if (probeSpec.kind === "moonshot") {
    const res = await fetchJsonWithTimeout(`${probeSpec.origin}/v1/users/me/balance`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs,
      fetchFn,
    });
    if (!res.ok) {
      return { quotaStatus: "error", errorCode: res.errorCode, httpStatus: res.status, buckets: [], quotaText: "" };
    }
    const amt = Number(res.data?.data?.available_balance);
    if (!Number.isFinite(amt)) {
      return { quotaStatus: "not_exposed", buckets: [], quotaText: "" };
    }
    const cur = probeSpec.origin.endsWith(".ai") ? "USD" : "CNY";
    return {
      quotaStatus: "ok",
      buckets: [],
      quotaText: formatMoney(amt, cur),
      balance: { amount: amt, currency: cur },
    };
  }

  return { quotaStatus: "not_exposed", buckets: [], quotaText: "" };
}

function readZCodeLocalDbStats(baseDir) {
  const dbPath = path.join(baseDir, ".zcode", "cli", "db", "db.sqlite");
  const out = {
    sessionCount: 0,
    latestModel: "",
    latestContextTokens: 0,
    totalTokensObserved: 0,
    latestUpdatedAt: "",
    byProvider: new Map(),
  };
  if (!existsSync(dbPath)) return out;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return out;
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const sRow = db
        .prepare("SELECT COUNT(*) AS cnt, MAX(time_updated) AS max_u FROM session WHERE parent_id IS NULL AND time_deleted IS NULL AND time_archived IS NULL")
        .get();
      out.sessionCount = Number(sRow?.cnt || 0);
      if (Number(sRow?.max_u) > 0) out.latestUpdatedAt = new Date(Number(sRow.max_u)).toISOString();
    } catch {}

    try {
      const rows = db
        .prepare(
          `SELECT provider_id, model_id,
                  COUNT(*) AS calls,
                  SUM(CASE WHEN computed_total_tokens > 0 THEN computed_total_tokens ELSE input_tokens + output_tokens END) AS tot_tok,
                  MAX(started_at) AS max_at
           FROM model_usage
           GROUP BY provider_id, model_id
           ORDER BY max_at DESC`
        )
        .all();
      for (const r of rows) {
        const pid = String(r.provider_id || "").trim();
        const mid = String(r.model_id || "").trim();
        const calls = Number(r.calls || 0);
        const tot = Number(r.tot_tok || 0);
        const maxAt = Number(r.max_at || 0);
        out.totalTokensObserved += tot;
        if (!out.latestModel && mid) out.latestModel = mid;
        if (maxAt > 0 && (!out.latestUpdatedAt || maxAt > Date.parse(out.latestUpdatedAt))) {
          out.latestUpdatedAt = new Date(maxAt).toISOString();
        }
        const key = pid || "unknown";
        let acc = out.byProvider.get(key);
        if (!acc) {
          acc = { providerId: key, calls: 0, totalTokens: 0, latestModel: mid, maxAt };
          out.byProvider.set(key, acc);
        }
        acc.calls += calls;
        acc.totalTokens += tot;
        if (maxAt >= acc.maxAt && mid) {
          acc.maxAt = maxAt;
          acc.latestModel = mid;
        }
      }
      const latestCompleted = db
        .prepare(
          "SELECT model_id, input_tokens FROM model_usage WHERE input_tokens > 0 ORDER BY started_at DESC LIMIT 1"
        )
        .get();
      if (latestCompleted) {
        if (latestCompleted.model_id) out.latestModel = String(latestCompleted.model_id);
        out.latestContextTokens = Number(latestCompleted.input_tokens || 0);
      }
    } catch {}
  } catch {
    return out;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
  return out;
}

function readOpenCodeLocalDbStats(dataHome) {
  const dbPath = path.join(dataHome, "opencode", "opencode.db");
  const out = {
    accountLoggedIn: false,
    accountHost: "",
    sessionCount: 0,
    latestModel: "",
    latestContextTokens: 0,
    totalTokensObserved: 0,
    latestUpdatedAt: "",
    byProvider: new Map(),
  };
  if (!existsSync(dbPath)) return out;
  const sqlite = getSqliteSync();
  if (!sqlite?.DatabaseSync) return out;
  let db = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const ctrl = db.prepare("SELECT url, active FROM control_account WHERE active = 1 LIMIT 1").get();
      if (ctrl) {
        out.accountLoggedIn = true;
        out.accountHost = extractSafeHost(ctrl.url);
      }
    } catch {}
    if (!out.accountLoggedIn) {
      try {
        const acct = db.prepare("SELECT url FROM account LIMIT 1").get();
        if (acct) {
          out.accountLoggedIn = true;
          out.accountHost = extractSafeHost(acct.url);
        }
      } catch {}
    }

    try {
      const sRows = db
        .prepare(
          `SELECT model, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_updated
           FROM session
           WHERE time_archived IS NULL
           ORDER BY time_updated DESC`
        )
        .all();
      out.sessionCount = sRows.length;
      for (const r of sRows) {
        if (!out.latestModel && r.model) out.latestModel = String(r.model);
        const inp = Number(r.tokens_input || 0) + Number(r.tokens_cache_read || 0);
        if (!out.latestContextTokens && inp > 0) out.latestContextTokens = inp;
        const tot =
          Number(r.tokens_input || 0) +
          Number(r.tokens_output || 0) +
          Number(r.tokens_reasoning || 0) +
          Number(r.tokens_cache_read || 0) +
          Number(r.tokens_cache_write || 0);
        out.totalTokensObserved += tot;
        if (!out.latestUpdatedAt && Number(r.time_updated) > 0) {
          out.latestUpdatedAt = new Date(Number(r.time_updated)).toISOString();
        }
      }
    } catch {}

    try {
      const msgs = db.prepare("SELECT data, time_created FROM message ORDER BY time_created DESC LIMIT 500").all();
      for (const m of msgs) {
        let d = null;
        try {
          d = JSON.parse(m.data || "{}");
        } catch {}
        if (!d || typeof d !== "object") continue;
        const pid = String(d.providerID || d.provider?.id || "").trim();
        const mid = String(d.modelID || d.model?.modelID || "").trim();
        if (pid) {
          let acc = out.byProvider.get(pid);
          if (!acc) {
            acc = { providerId: pid, calls: 0, totalTokens: 0, latestModel: mid };
            out.byProvider.set(pid, acc);
          }
          acc.calls += 1;
          const tok =
            Number(d.tokens?.total || 0) ||
            Number(d.tokens?.input || 0) +
              Number(d.tokens?.output || 0) +
              Number(d.tokens?.reasoning || 0) +
              Number(d.tokens?.cache?.read || 0) +
              Number(d.tokens?.cache?.write || 0);
          acc.totalTokens += tok;
          if (!acc.latestModel && mid) acc.latestModel = mid;
        }
      }
    } catch {}
  } catch {
    return out;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
  return out;
}

function summarizeModelsList(models, cap = 6) {
  const clean = [];
  const seen = new Set();
  for (const m of models) {
    const s = String(m || "").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    clean.push(s);
  }
  return {
    models: clean.slice(0, cap),
    modelCount: clean.length,
  };
}

function isOfficialZCodeBuiltinId(id) {
  return /^builtin:(bigmodel|zai)(-coding-plan|-start-plan)?$/i.test(String(id || "").trim());
}

function hasZCodeV2OAuthCred(creds) {
  if (!creds || typeof creds !== "object") return { loggedIn: false, family: "" };
  for (const [key, val] of Object.entries(creds)) {
    const k = String(key || "").trim();
    if (!k || /^zcodefeedbackclientid$/i.test(k) || /^oauth:active_provider$/i.test(k)) continue;
    if (/^oauth:([^:]+):(access_token|refresh_token|token|user_info)$/i.test(k) && hasSecretValue(val)) {
      const m = k.match(/^oauth:([^:]+):/i);
      return { loggedIn: true, family: m ? m[1] : "bigmodel" };
    }
    if (/^(account-provider:|project-key-location:|zcodejwttoken)/i.test(k) && hasSecretValue(val)) {
      return { loggedIn: true, family: k.toLowerCase().includes("zai") ? "zai" : "bigmodel" };
    }
  }
  return { loggedIn: false, family: "" };
}

function resolveZCodeObservedForProvider(dbStats, providerId) {
  if (!dbStats?.byProvider) return null;
  if (dbStats.byProvider.has(providerId)) {
    const d = dbStats.byProvider.get(providerId);
    return { calls: d.calls, totalTokens: d.totalTokens, latestModel: d.latestModel };
  }
  if (/^builtin:bigmodel|^bigmodel/i.test(providerId)) {
    let calls = 0;
    let totalTokens = 0;
    let latestModel = "";
    for (const [k, v] of dbStats.byProvider.entries()) {
      if (/bigmodel/i.test(k)) {
        calls += v.calls;
        totalTokens += v.totalTokens;
        if (!latestModel && v.latestModel) latestModel = v.latestModel;
      }
    }
    if (calls > 0 || totalTokens > 0) return { calls, totalTokens, latestModel };
  }
  return null;
}

export async function collectZCodeQuota({
  homeDir = os.homedir(),
  env = process.env,
  fetchFn = globalThis.fetch,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const baseDir = hasNonEmptyString(env?.ZCODE_DATA_BASE_DIR)
    ? resolveUserPath(env.ZCODE_DATA_BASE_DIR, homeDir)
    : homeDir;
  const v2Dir = path.join(baseDir, ".zcode", "v2");
  const runnerV2Dir = path.join(baseDir, ".zcode", "runner-home", ".zcode", "v2");
  const legacyCliDir = path.join(baseDir, ".zcode", "cli");

  const overrideCfg = hasNonEmptyString(env?.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE)
    ? resolveUserPath(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, homeDir)
    : "";
  const overrideCred = hasNonEmptyString(env?.ZCODE_CREDENTIALS_FILE)
    ? resolveUserPath(env.ZCODE_CREDENTIALS_FILE, homeDir)
    : "";

  const settingJson = readJsonSafe(path.join(v2Dir, "setting.json")) || readJsonSafe(path.join(runnerV2Dir, "setting.json"));
  const credsJson = readJsonSafe(overrideCred || path.join(v2Dir, "credentials.json"));
  const v2ConfigJson = readJsonSafe(path.join(v2Dir, "config.json"));
  const runnerConfigJson = readJsonSafe(path.join(runnerV2Dir, "config.json"));

  const hasAnyFile = Boolean(
    settingJson ||
      credsJson ||
      v2ConfigJson ||
      runnerConfigJson ||
      existsSync(overrideCfg || path.join(v2Dir, "provider_config.json")) ||
      existsSync(path.join(runnerV2Dir, "provider_config.json")) ||
      existsSync(path.join(legacyCliDir, "provider_config.json")) ||
      existsSync(path.join(legacyCliDir, "auth.json"))
  );

  const dbStats = readZCodeLocalDbStats(baseDir);

  const envOfficialKey =
    (hasNonEmptyString(env?.ZHIPU_API_KEY) && env.ZHIPU_API_KEY.trim()) ||
    (hasNonEmptyString(env?.GLM_API_KEY) && env.GLM_API_KEY.trim()) ||
    (hasNonEmptyString(env?.BIGMODEL_API_KEY) && env.BIGMODEL_API_KEY.trim()) ||
    "";

  const oauthCred = hasZCodeV2OAuthCred(credsJson);
  const settingDomain = String(settingJson?.providerFamilyDomain || oauthCred.family || "bigmodel").toLowerCase();
  const settingSelectedKey = settingJson?.modelProviderFamilySelectedKeys?.[settingDomain] || "";
  const settingPlanKind = settingJson?.providerFamilyConnectionSelections?.[settingDomain]?.kind || "";

  // Inspect official & custom providers from v2/config.json (+ runner-home fallback)
  let officialCandidate = null;
  const rawThirdParty = [];
  const seenProviderIds = new Set();

  let defaultProviderId = "";
  let defaultModelId = "";

  for (const cfgObj of [v2ConfigJson, runnerConfigJson]) {
    if (!cfgObj || typeof cfgObj !== "object" || !cfgObj.provider || typeof cfgObj.provider !== "object") continue;
    for (const [pid, pObj] of Object.entries(cfgObj.provider)) {
      if (!pObj || typeof pObj !== "object") continue;
      if (isOfficialZCodeBuiltinId(pid)) {
        if (pObj.enabled === false) continue;
        const cred = extractCredentialFromAny(pObj.options);
        const isSelected = Boolean(settingSelectedKey && settingSelectedKey.includes(pid));
        if (cred.hasCredential || isSelected) {
          const models = pObj.models && typeof pObj.models === "object" ? Object.keys(pObj.models) : [];
          const candidate = {
            id: pid,
            name: String(pObj.name || pid),
            host: extractSafeHost(pObj.options?.baseURL || pObj.options?.baseUrl || ""),
            baseUrl: String(pObj.options?.baseURL || pObj.options?.baseUrl || ""),
            hasCredential: cred.hasCredential,
            authKind: cred.authKind,
            plainKey: cred.plainKey,
            models,
          };
          if (!officialCandidate || (!officialCandidate.plainKey && candidate.plainKey) || pid.includes("coding-plan")) {
            officialCandidate = candidate;
          }
        }
        continue;
      }

      if (pObj.enabled === false || seenProviderIds.has(pid)) continue;
      const cred = extractCredentialFromAny(pObj.options || pObj);
      const baseUrl = String(pObj.options?.baseURL || pObj.options?.baseUrl || pObj.baseURL || "");
      const host = extractSafeHost(baseUrl);
      const models = pObj.models && typeof pObj.models === "object" ? Object.keys(pObj.models) : [];
      if (!cred.hasCredential && !host && models.length === 0) continue;
      seenProviderIds.add(pid);
      rawThirdParty.push({
        id: pid,
        name: String(pObj.name || pid),
        host,
        baseUrl,
        hasCredential: cred.hasCredential,
        authKind: cred.authKind,
        plainKey: cred.plainKey,
        models,
        localQuota: extractLocalConfiguredQuota(pObj),
      });
    }
  }

  // Inspect provider_config.json files (v2 primary, runner-home, legacy cli)
  const providerCfgPaths = [
    overrideCfg || path.join(v2Dir, "provider_config.json"),
    path.join(runnerV2Dir, "provider_config.json"),
    path.join(legacyCliDir, "provider_config.json"),
  ];
  for (const cfgPath of providerCfgPaths) {
    const cfg = readJsonSafe(cfgPath);
    if (!cfg || typeof cfg !== "object") continue;
    const root = cfg.config && typeof cfg.config === "object" ? cfg.config : cfg;
    const sel = root.defaultModelSelection || cfg.defaultModelSelection;
    if (sel && !defaultProviderId && !defaultModelId) {
      defaultProviderId = String(sel.providerId || sel.provider || "").trim();
      defaultModelId = String(sel.modelId || sel.model || "").trim();
    }

    const modelRules = [
      ...(Array.isArray(root.modelConfigRules?.providerModelRules) ? root.modelConfigRules.providerModelRules : []),
      ...(Array.isArray(root.modelConfigRules?.manualProviderModelRules) ? root.modelConfigRules.manualProviderModelRules : []),
    ];
    const modelsByProv = new Map();
    for (const mr of modelRules) {
      if (!mr || typeof mr !== "object" || mr.enabled === false || mr.config?.enabled === false) continue;
      const pid = String(mr.providerId || "").trim();
      const mid = String(mr.modelId || mr.id || "").trim();
      if (!pid || !mid) continue;
      if (!modelsByProv.has(pid)) modelsByProv.set(pid, []);
      modelsByProv.get(pid).push(mid);
    }

    const rules = Array.isArray(root.providerConfigRules?.providerRules) ? root.providerConfigRules.providerRules : [];
    for (const r of rules) {
      if (!r || typeof r !== "object" || r.enabled === false) continue;
      const pid = String(r.providerId || "").trim();
      if (!pid || seenProviderIds.has(pid)) continue;
      const accessCred = extractCredentialFromAny(r.config?.access || r.config || r);
      const baseUrl = String(r.config?.api?.baseUrl || r.config?.api?.baseURL || "");
      const host = extractSafeHost(baseUrl);
      const models = [
        ...(modelsByProv.get(pid) || []),
        ...(Array.isArray(r.config?.personalModelIds) ? r.config.personalModelIds : []),
        ...(Array.isArray(r.config?.modelOrder) ? r.config.modelOrder : []),
      ];
      if (!accessCred.hasCredential && !host && models.length === 0) continue;
      seenProviderIds.add(pid);
      rawThirdParty.push({
        id: pid,
        name: String(r.providerName || pid),
        host,
        baseUrl,
        hasCredential: accessCred.hasCredential,
        authKind: accessCred.authKind,
        plainKey: accessCred.plainKey,
        models,
        localQuota: extractLocalConfiguredQuota(r.config || r),
      });
    }

    if (cfg.providers && typeof cfg.providers === "object") {
      for (const [pid, pObj] of Object.entries(cfg.providers)) {
        if (!pObj || typeof pObj !== "object" || pObj.enabled === false || seenProviderIds.has(pid)) continue;
        const cred = extractCredentialFromAny(pObj);
        const baseUrl = String(pObj.baseUrl || pObj.baseURL || "");
        const host = extractSafeHost(baseUrl);
        const models = Array.isArray(pObj.models)
          ? pObj.models.map((m) => (typeof m === "string" ? m : m?.id || m?.modelId)).filter(Boolean)
          : pObj.models && typeof pObj.models === "object"
          ? Object.keys(pObj.models)
          : [];
        if (!cred.hasCredential && !host && models.length === 0) continue;
        seenProviderIds.add(pid);
        rawThirdParty.push({
          id: pid,
          name: String(pObj.name || pid),
          host,
          baseUrl,
          hasCredential: cred.hasCredential,
          authKind: cred.authKind,
          plainKey: cred.plainKey,
          models,
          localQuota: extractLocalConfiguredQuota(pObj),
        });
      }
    }
  }

  // Legacy CLI auth.json fallback
  const legacyAuth = readJsonSafe(path.join(legacyCliDir, "auth.json"));
  let legacyOfficialLoggedIn = false;
  if (legacyAuth && typeof legacyAuth === "object") {
    for (const [pid, val] of Object.entries(legacyAuth)) {
      const cred = extractCredentialFromAny(val);
      if (!cred.hasCredential) continue;
      if (/^(zhipu|bigmodel|zai|zcode)$/i.test(pid)) {
        legacyOfficialLoggedIn = true;
        if (!officialCandidate) {
          officialCandidate = {
            id: pid,
            name: pid.toLowerCase().includes("zai") ? "Z.ai Coding Plan" : "BigModel Coding Plan",
            host: pid.toLowerCase().includes("zai") ? "api.z.ai" : "open.bigmodel.cn",
            baseUrl: pid.toLowerCase().includes("zai") ? "https://api.z.ai/api/anthropic" : "https://open.bigmodel.cn/api/anthropic",
            hasCredential: true,
            authKind: cred.authKind,
            plainKey: cred.plainKey,
            models: [],
          };
        }
      } else if (!seenProviderIds.has(pid)) {
        seenProviderIds.add(pid);
        rawThirdParty.push({
          id: pid,
          name: pid,
          host: "",
          baseUrl: "",
          hasCredential: true,
          authKind: cred.authKind,
          plainKey: cred.plainKey,
          models: [],
          localQuota: null,
        });
      }
    }
  }

  const officialLoggedIn = Boolean(
    envOfficialKey ||
      oauthCred.loggedIn ||
      legacyOfficialLoggedIn ||
      officialCandidate?.hasCredential
  );

  // Official quota probe
  let officialProbeResult = null;
  let officialCanProbe = false;
  const effectiveOfficialKey = officialCandidate?.plainKey || envOfficialKey;
  if (officialLoggedIn && effectiveOfficialKey) {
    const isZai = settingDomain === "zai" || Boolean(officialCandidate?.id?.includes("zai") || officialCandidate?.host?.includes("z.ai"));
    officialCanProbe = true;
    officialProbeResult = await probeKnownProviderQuota({
      probeSpec: {
        kind: "bigmodel_coding_plan",
        origin: isZai ? "https://api.z.ai" : "https://open.bigmodel.cn",
      },
      apiKey: effectiveOfficialKey,
      includeSubscription: true,
      fetchFn,
      timeoutMs,
    });
  }

  // Probe third-party providers concurrently
  const thirdPartyProbed = await Promise.all(
    rawThirdParty.map(async (tp) => {
      let probeRes = tp.localQuota || { quotaStatus: "not_exposed", buckets: [], quotaText: "" };
      if (!tp.localQuota && tp.plainKey) {
        const probeSpec = classifyProviderProbeKind({
          providerId: tp.id,
          host: tp.host,
          baseUrl: tp.baseUrl,
          name: tp.name,
        });
        if (probeSpec) {
          probeRes = await probeKnownProviderQuota({
            probeSpec,
            apiKey: tp.plainKey,
            includeSubscription: false,
            fetchFn,
            timeoutMs,
          });
        }
      }
      const mSummary = summarizeModelsList(tp.models);
      const isDefault = Boolean(defaultProviderId && tp.id === defaultProviderId);
      const obs = resolveZCodeObservedForProvider(dbStats, tp.id);
      return {
        id: tp.id,
        name: tp.name,
        sourceType: "third_party",
        host: tp.host,
        authKind: tp.authKind,
        hasCredential: Boolean(tp.hasCredential),
        enabled: true,
        isDefault,
        ...(isDefault && defaultModelId ? { defaultModel: defaultModelId } : {}),
        models: mSummary.models,
        modelCount: mSummary.modelCount,
        quotaStatus: probeRes.quotaStatus || "not_exposed",
        quotaText: probeRes.quotaText || "",
        ...(Array.isArray(probeRes.buckets) && probeRes.buckets.length > 0 ? { buckets: probeRes.buckets } : {}),
        ...(probeRes.balance ? { balance: probeRes.balance } : {}),
        ...(probeRes.errorCode ? { errorCode: probeRes.errorCode } : {}),
        ...(probeRes.httpStatus ? { httpStatus: probeRes.httpStatus } : {}),
        ...(probeRes.error ? { error: sanitizeQuotaText(probeRes.error) } : {}),
        ...(obs ? { observedUsage: obs } : {}),
      };
    })
  );

  const providers = [];
  let planType = "";
  let officialBuckets = [];
  let officialError = "";

  if (officialLoggedIn) {
    const offName =
      officialCandidate?.name ||
      (settingDomain === "zai" ? "Z.ai Coding Plan" : "BigModel Coding Plan");
    const offHost =
      officialCandidate?.host || (settingDomain === "zai" ? "api.z.ai" : "open.bigmodel.cn");
    const offId = officialCandidate?.id || (envOfficialKey ? "env:bigmodel" : "oauth:bigmodel");
    const mSummary = summarizeModelsList(officialCandidate?.models || []);
    const obs = resolveZCodeObservedForProvider(dbStats, offId);

    if (officialProbeResult?.quotaStatus === "ok") {
      officialBuckets = officialProbeResult.buckets || [];
      planType = officialProbeResult.planType || (settingPlanKind ? settingPlanKind.replace(/-/g, " ") : "");
    } else if (officialProbeResult?.quotaStatus === "error") {
      officialError =
        officialProbeResult.errorCode === "timeout"
          ? "timeout"
          : officialProbeResult.httpStatus
          ? `HTTP ${officialProbeResult.httpStatus}`
          : officialProbeResult.error || "request_failed";
    } else if (officialProbeResult?.planType) {
      planType = officialProbeResult.planType;
    }

    providers.push({
      id: offId,
      name: offName,
      sourceType: "official",
      host: offHost,
      authKind: envOfficialKey && !officialCandidate?.plainKey ? "env" : oauthCred.loggedIn ? "oauth" : officialCandidate?.authKind || "oauth",
      hasCredential: true,
      enabled: true,
      isDefault: Boolean(defaultProviderId === offId || (!defaultProviderId && officialLoggedIn)),
      models: mSummary.models,
      modelCount: mSummary.modelCount,
      quotaStatus:
        officialProbeResult?.quotaStatus === "ok"
          ? "ok"
          : officialProbeResult?.quotaStatus === "error"
          ? "error"
          : "not_exposed",
      quotaText: officialProbeResult?.quotaText || "",
      ...(officialProbeResult?.errorCode ? { errorCode: officialProbeResult.errorCode } : {}),
      ...(officialProbeResult?.httpStatus ? { httpStatus: officialProbeResult.httpStatus } : {}),
      ...(obs ? { observedUsage: obs } : {}),
    });
  }

  for (const tp of thirdPartyProbed) {
    providers.push(tp);
  }

  let quotaStatus = "unauthenticated";
  let quotaSupported = false;
  if (officialLoggedIn) {
    if (officialCanProbe) {
      quotaSupported = true;
      quotaStatus = officialBuckets.length > 0 ? "ok" : officialProbeResult?.quotaStatus === "not_exposed" ? "logged_in_unexposed" : "unavailable";
    } else {
      quotaSupported = false;
      quotaStatus = "logged_in_unexposed";
    }
  } else if (thirdPartyProbed.length > 0) {
    quotaSupported = false;
    quotaStatus = "third_party_only";
  }

  return {
    hasAnyConfig: hasAnyFile || Boolean(envOfficialKey) || dbStats.sessionCount > 0,
    quotaSupported,
    quotaStatus,
    ...(officialError ? { error: officialError } : {}),
    ...(planType ? { planType } : {}),
    officialAuth: {
      loggedIn: officialLoggedIn,
      provider: officialLoggedIn ? providers[0]?.name || "BigModel" : "",
      authKind: officialLoggedIn ? providers[0]?.authKind || "oauth" : "none",
    },
    buckets: officialBuckets,
    providers,
    localUsage: {
      sessionCount: dbStats.sessionCount,
      latestModel: dbStats.latestModel || defaultModelId,
      latestContextTokens: dbStats.latestContextTokens,
      totalTokensObserved: dbStats.totalTokensObserved,
      latestUpdatedAt: dbStats.latestUpdatedAt,
    },
  };
}

const OPENCODE_OFFICIAL_IDS = new Set(["opencode", "opencode-go", "opencode-zen"]);
const OPENCODE_THIRD_PARTY_ENV_MAP = [
  { envKey: "ANTHROPIC_API_KEY", id: "anthropic", name: "Anthropic", host: "api.anthropic.com" },
  { envKey: "OPENAI_API_KEY", id: "openai", name: "OpenAI", host: "api.openai.com" },
  { envKey: "OPENROUTER_API_KEY", id: "openrouter", name: "OpenRouter", host: "openrouter.ai" },
  { envKey: "DEEPSEEK_API_KEY", id: "deepseek", name: "DeepSeek", host: "api.deepseek.com" },
  { envKey: "ZHIPU_API_KEY", id: "zhipuai", name: "Zhipu / BigModel", host: "open.bigmodel.cn" },
  { envKey: "GEMINI_API_KEY", id: "google", name: "Google Gemini", host: "generativelanguage.googleapis.com" },
  { envKey: "GOOGLE_GENERATIVE_AI_API_KEY", id: "google", name: "Google Gemini", host: "generativelanguage.googleapis.com" },
  { envKey: "GROQ_API_KEY", id: "groq", name: "Groq", host: "api.groq.com" },
  { envKey: "XAI_API_KEY", id: "xai", name: "xAI", host: "api.x.ai" },
  { envKey: "MISTRAL_API_KEY", id: "mistral", name: "Mistral", host: "api.mistral.ai" },
  { envKey: "AZURE_OPENAI_API_KEY", id: "azure", name: "Azure OpenAI", host: "" },
];

function formatOfficialOpenCodeName(id) {
  const low = String(id || "").toLowerCase();
  if (low === "opencode-go") return "OpenCode Go";
  if (low === "opencode-zen") return "OpenCode Zen";
  return "OpenCode";
}

export async function collectOpenCodeQuota({
  homeDir = os.homedir(),
  env = process.env,
  fetchFn = globalThis.fetch,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const dataHome = hasNonEmptyString(env?.XDG_DATA_HOME)
    ? resolveUserPath(env.XDG_DATA_HOME, homeDir)
    : path.join(homeDir, ".local", "share");
  const configHome = hasNonEmptyString(env?.XDG_CONFIG_HOME)
    ? resolveUserPath(env.XDG_CONFIG_HOME, homeDir)
    : path.join(homeDir, ".config");

  const authPath = path.join(dataHome, "opencode", "auth.json");
  const authData = readJsonSafe(authPath);

  const cfgCandidates = [
    hasNonEmptyString(env?.OPENCODE_CONFIG) ? resolveUserPath(env.OPENCODE_CONFIG, homeDir) : "",
    path.join(configHome, "opencode", "opencode.json"),
    path.join(configHome, "opencode", "opencode.jsonc"),
  ].filter(Boolean);

  let opencodeCfg = null;
  for (const cp of cfgCandidates) {
    if (!existsSync(cp)) continue;
    const parsed = readJsonSafe(cp, { jsonc: cp.toLowerCase().endsWith(".jsonc") });
    if (parsed && typeof parsed === "object") {
      opencodeCfg = parsed;
      break;
    }
  }

  const dbStats = readOpenCodeLocalDbStats(dataHome);

  const defaultFullModel = String(opencodeCfg?.model || "").trim();
  const smallModel = String(opencodeCfg?.small_model || "").trim();
  let defaultProviderId = "";
  let defaultModelId = defaultFullModel;
  if (defaultFullModel.includes("/")) {
    const slashIdx = defaultFullModel.indexOf("/");
    defaultProviderId = defaultFullModel.slice(0, slashIdx).trim();
    defaultModelId = defaultFullModel.slice(slashIdx + 1).trim();
  }

  const officialItems = [];
  const officialSeen = new Set();
  const thirdPartyMap = new Map();

  function upsertThirdParty(id, patch) {
    const key = String(id || "").trim();
    if (!key) return;
    const existing = thirdPartyMap.get(key) || {
      id: key,
      name: key,
      host: "",
      baseUrl: "",
      hasCredential: false,
      authKind: "none",
      plainKey: "",
      models: [],
      localQuota: null,
    };
    const mergedModels = [...existing.models, ...(Array.isArray(patch.models) ? patch.models : [])];
    thirdPartyMap.set(key, {
      ...existing,
      ...patch,
      name: patch.name || existing.name || key,
      host: patch.host || existing.host || "",
      baseUrl: patch.baseUrl || existing.baseUrl || "",
      hasCredential: Boolean(existing.hasCredential || patch.hasCredential),
      authKind: patch.authKind && patch.authKind !== "none" ? patch.authKind : existing.authKind,
      plainKey: patch.plainKey || existing.plainKey || "",
      models: mergedModels,
      localQuota: patch.localQuota || existing.localQuota || null,
    });
  }

  // 1. Parse auth.json
  if (authData && typeof authData === "object") {
    for (const [pid, val] of Object.entries(authData)) {
      const cred = extractCredentialFromAny(val);
      if (!cred.hasCredential) continue;
      if (OPENCODE_OFFICIAL_IDS.has(pid.toLowerCase())) {
        if (!officialSeen.has(pid.toLowerCase())) {
          officialSeen.add(pid.toLowerCase());
          officialItems.push({
            id: pid,
            name: formatOfficialOpenCodeName(pid),
            host: "opencode.ai",
            authKind: cred.authKind,
            hasCredential: true,
            models: [],
          });
        }
      } else {
        upsertThirdParty(pid, {
          hasCredential: true,
          authKind: cred.authKind,
          plainKey: cred.plainKey,
        });
      }
    }
  }

  // 2. Parse opencode.json / opencode.jsonc provider block
  if (opencodeCfg?.provider && typeof opencodeCfg.provider === "object") {
    for (const [pid, pObj] of Object.entries(opencodeCfg.provider)) {
      if (!pObj || typeof pObj !== "object" || pObj.enabled === false) continue;
      const baseUrl = String(pObj.options?.baseURL || pObj.options?.baseUrl || pObj.api || "");
      const host = extractSafeHost(baseUrl);
      const cred = extractCredentialFromAny(pObj.options || pObj);
      const models = pObj.models && typeof pObj.models === "object" ? Object.keys(pObj.models) : [];
      if (defaultProviderId === pid && defaultModelId) models.unshift(defaultModelId);
      if (smallModel.startsWith(`${pid}/`)) models.push(smallModel.slice(pid.length + 1));

      if (OPENCODE_OFFICIAL_IDS.has(pid.toLowerCase()) && !host) {
        if (cred.hasCredential && !officialSeen.has(pid.toLowerCase())) {
          officialSeen.add(pid.toLowerCase());
          officialItems.push({
            id: pid,
            name: String(pObj.name || formatOfficialOpenCodeName(pid)),
            host: "opencode.ai",
            authKind: cred.authKind,
            hasCredential: true,
            models,
          });
        }
      } else {
        upsertThirdParty(pid, {
          name: String(pObj.name || pid),
          host,
          baseUrl,
          hasCredential: cred.hasCredential,
          authKind: cred.authKind,
          plainKey: cred.plainKey,
          models,
          localQuota: extractLocalConfiguredQuota(pObj),
        });
      }
    }
  }

  // 3. Parse ENV keys
  if (hasNonEmptyString(env?.OPENCODE_API_KEY) && !officialSeen.has("opencode")) {
    officialSeen.add("opencode");
    officialItems.push({
      id: "opencode",
      name: "OpenCode",
      host: "opencode.ai",
      authKind: "env",
      hasCredential: true,
      models: [],
    });
  }

  for (const item of OPENCODE_THIRD_PARTY_ENV_MAP) {
    if (!hasNonEmptyString(env?.[item.envKey])) continue;
    const existing = thirdPartyMap.get(item.id);
    if (existing) {
      if (!existing.plainKey) {
        existing.plainKey = env[item.envKey].trim();
        existing.hasCredential = true;
        if (existing.authKind === "none") existing.authKind = "env";
      }
    } else {
      upsertThirdParty(item.id, {
        name: item.name,
        host: item.host,
        hasCredential: true,
        authKind: "env",
        plainKey: env[item.envKey].trim(),
        models: [],
      });
    }
  }

  // 4. OpenCode DB control_account / account fallback
  if (dbStats.accountLoggedIn && officialItems.length === 0) {
    officialItems.push({
      id: "opencode-account",
      name: "OpenCode Account",
      host: dbStats.accountHost || "opencode.ai",
      authKind: "oauth",
      hasCredential: true,
      models: [],
    });
  }

  const officialLoggedIn = officialItems.length > 0;

  // Probe third-party providers concurrently
  const thirdPartyProbed = await Promise.all(
    Array.from(thirdPartyMap.values()).map(async (tp) => {
      let probeRes = tp.localQuota || { quotaStatus: "not_exposed", buckets: [], quotaText: "" };
      if (!tp.localQuota && tp.plainKey) {
        const probeSpec = classifyProviderProbeKind({
          providerId: tp.id,
          host: tp.host,
          baseUrl: tp.baseUrl,
          name: tp.name,
        });
        if (probeSpec) {
          probeRes = await probeKnownProviderQuota({
            probeSpec,
            apiKey: tp.plainKey,
            includeSubscription: false,
            fetchFn,
            timeoutMs,
          });
        }
      }
      const mSummary = summarizeModelsList(tp.models);
      const isDefault = Boolean(defaultProviderId && tp.id === defaultProviderId);
      const obsRaw = dbStats.byProvider.get(tp.id);
      const obs = obsRaw ? { calls: obsRaw.calls, totalTokens: obsRaw.totalTokens, latestModel: obsRaw.latestModel } : null;
      return {
        id: tp.id,
        name: tp.name,
        sourceType: "third_party",
        host: tp.host,
        authKind: tp.authKind,
        hasCredential: Boolean(tp.hasCredential),
        enabled: true,
        isDefault,
        ...(isDefault && defaultModelId ? { defaultModel: defaultModelId } : {}),
        models: mSummary.models,
        modelCount: mSummary.modelCount,
        quotaStatus: probeRes.quotaStatus || "not_exposed",
        quotaText: probeRes.quotaText || "",
        ...(Array.isArray(probeRes.buckets) && probeRes.buckets.length > 0 ? { buckets: probeRes.buckets } : {}),
        ...(probeRes.balance ? { balance: probeRes.balance } : {}),
        ...(probeRes.errorCode ? { errorCode: probeRes.errorCode } : {}),
        ...(probeRes.httpStatus ? { httpStatus: probeRes.httpStatus } : {}),
        ...(probeRes.error ? { error: sanitizeQuotaText(probeRes.error) } : {}),
        ...(obs ? { observedUsage: obs } : {}),
      };
    })
  );

  const providers = [
    ...officialItems.map((o) => {
      const mSummary = summarizeModelsList(o.models);
      const isDefault = Boolean(defaultProviderId === o.id || (!defaultProviderId && officialItems.length === 1 && thirdPartyProbed.length === 0));
      const obsRaw = dbStats.byProvider.get(o.id);
      const obs = obsRaw ? { calls: obsRaw.calls, totalTokens: obsRaw.totalTokens, latestModel: obsRaw.latestModel } : null;
      return {
        id: o.id,
        name: o.name,
        sourceType: "official",
        host: o.host,
        authKind: o.authKind,
        hasCredential: true,
        enabled: true,
        isDefault,
        ...(isDefault && defaultModelId ? { defaultModel: defaultModelId } : {}),
        models: mSummary.models,
        modelCount: mSummary.modelCount,
        quotaStatus: "not_exposed",
        quotaText: "",
        ...(obs ? { observedUsage: obs } : {}),
      };
    }),
    ...thirdPartyProbed,
  ];

  let quotaStatus = "unauthenticated";
  if (officialLoggedIn) {
    quotaStatus = "logged_in_unexposed";
  } else if (thirdPartyProbed.length > 0) {
    quotaStatus = "third_party_only";
  }

  return {
    hasAnyConfig: Boolean(authData || opencodeCfg || officialLoggedIn || thirdPartyProbed.length > 0 || dbStats.sessionCount > 0),
    quotaSupported: false,
    quotaStatus,
    officialAuth: {
      loggedIn: officialLoggedIn,
      provider: officialLoggedIn ? officialItems[0].name : "",
      authKind: officialLoggedIn ? officialItems[0].authKind : "none",
    },
    ...(defaultFullModel ? { defaultModel: defaultFullModel } : {}),
    buckets: [],
    providers,
    localUsage: {
      sessionCount: dbStats.sessionCount,
      latestModel: dbStats.latestModel || defaultFullModel,
      latestContextTokens: dbStats.latestContextTokens,
      totalTokensObserved: dbStats.totalTokensObserved,
      latestUpdatedAt: dbStats.latestUpdatedAt,
    },
  };
}

function readTailByteSlice(filePath, offset, length) {
  let fd = -1;
  try {
    fd = openSync(filePath, "r");
    const st = fstatSync(fd);
    if (st.size <= 0) return { text: "", size: 0, mtimeMs: st.mtimeMs, truncatedHead: false };
    const start = offset < 0 ? Math.max(0, st.size + offset) : Math.min(offset, st.size);
    const toRead = Math.min(length, Math.max(0, st.size - start));
    if (toRead <= 0) return { text: "", size: st.size, mtimeMs: st.mtimeMs, truncatedHead: false };
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buf, 0, toRead, start);
    return {
      text: buf.subarray(0, bytesRead).toString("utf8"),
      size: st.size,
      mtimeMs: st.mtimeMs,
      truncatedHead: start > 0,
    };
  } catch {
    return { text: "", size: 0, mtimeMs: 0, truncatedHead: false };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export function formatCodexWindowLabel(windowMinutes, fallback = "5h") {
  const mins = Number(windowMinutes);
  if (!Number.isFinite(mins) || mins <= 0) return fallback;
  if (mins === 300) return "5h";
  if (mins === 10080) return "7d";
  if (mins === 43200) return "30d";
  if (mins % 1440 === 0) return `${Math.round(mins / 1440)}d`;
  if (mins % 60 === 0) return `${Math.round(mins / 60)}h`;
  return `${mins}m`;
}

export function parseCodexRateLimits(rl) {
  if (!rl || typeof rl !== "object") return null;
  const parseBucket = (b, fallbackWindow) => {
    if (!b || !Number.isFinite(Number(b.used_percent))) return null;
    const usedPercent = Math.max(0, Math.min(100, Math.round(Number(b.used_percent))));
    const windowMinutes = Number(b.window_minutes) || 0;
    const window = formatCodexWindowLabel(windowMinutes, fallbackWindow);
    const resetSec = Number(b.resets_at) || 0;
    return {
      window,
      windowMinutes,
      usedPercent,
      remainingPercent: Math.max(0, 100 - usedPercent),
      resetAt: resetSec > 0 ? new Date(resetSec * 1000).toISOString() : "",
    };
  };
  const primary = parseBucket(rl.primary, "5h");
  const secondary = parseBucket(rl.secondary, "7d");
  if (!primary && !secondary) return null;
  const parts = [];
  if (primary) parts.push(`${primary.window} ${primary.usedPercent}%`);
  if (secondary) parts.push(`${secondary.window} ${secondary.usedPercent}%`);
  return {
    quotaPct: primary ? primary.usedPercent : secondary ? secondary.usedPercent : null,
    quotaLabel: parts.join(" / "),
    rateLimits: {
      planType: rl.plan_type ? String(rl.plan_type) : "",
      ...(primary ? { primary } : {}),
      ...(secondary ? { secondary } : {}),
      ...(rl.credits && typeof rl.credits === "object" ? { credits: rl.credits } : {}),
    },
  };
}

export function readLatestCodexRateLimits(homeDir = os.homedir(), maxFiles = 8) {
  const codexRoot = path.join(homeDir, ".codex", "sessions");
  const files = listAllCodexRolloutFiles(codexRoot).slice(0, maxFiles);
  for (const f of files) {
    const slice = readTailByteSlice(f.full, -131072, 131072);
    const lines = slice.text.split(/\r?\n/);
    if (slice.truncatedHead) lines.shift();
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line || !line.includes("rate_limits")) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.type === "event_msg" && obj.payload?.type === "token_count" && obj.payload.rate_limits) {
          const parsed = parseCodexRateLimits(obj.payload.rate_limits);
          if (parsed) {
            const uuidMatch = String(f.name || "").match(
              /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
            );
            return {
              ...parsed,
              sessionId: uuidMatch ? uuidMatch[0] : "",
              updatedAt: new Date(f.mtimeMs).toISOString(),
            };
          }
        }
      } catch {}
    }
  }
  return null;
}

function runWithTimeout(promiseFactory, timeoutMs, fallbackValue) {
  const budget = Math.max(10, Number(timeoutMs) || DEFAULT_ENGINE_QUOTA_TIMEOUT_MS);
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true, value: fallbackValue }), budget);
    timer.unref?.();
  });
  let taskPromise;
  try {
    taskPromise = Promise.resolve(promiseFactory()).then(
      (value) => ({ timedOut: false, value }),
      (err) => ({ timedOut: false, error: err, value: fallbackValue })
    );
  } catch (err) {
    taskPromise = Promise.resolve({ timedOut: false, error: err, value: fallbackValue });
  }
  return Promise.race([taskPromise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function resolveAgyBinary(agProbe, homeDir, env = process.env) {
  if (agProbe?.hasAgyCli && /agy/i.test(agProbe?.executable || "")) {
    return agProbe.executable;
  }
  if (env?.AGY_BIN && existsSync(env.AGY_BIN)) {
    return env.AGY_BIN;
  }
  const localAppData =
    homeDir === os.homedir()
      ? env?.LOCALAPPDATA || path.join(homeDir, "AppData", "Local")
      : path.join(homeDir, "AppData", "Local");
  const candidate =
    process.platform === "win32"
      ? path.join(localAppData, "agy", "bin", "agy.exe")
      : path.join(homeDir, ".local", "bin", "agy");
  return existsSync(candidate) ? candidate : "";
}

export async function collectAntigravityQuota({
  agProbe = null,
  homeDir = os.homedir(),
  env = process.env,
  timeoutMs = DEFAULT_ENGINE_QUOTA_TIMEOUT_MS,
  execFileFn = execFileAsync,
} = {}) {
  const agyBin = resolveAgyBinary(agProbe, homeDir, env);
  if (!agyBin) {
    return { quotaStatus: agProbe?.issue === "not_logged_in" ? "unauthenticated" : "unavailable", groups: [], error: "" };
  }
  try {
    const res = await runWithTimeout(
      () =>
        execFileFn(agyBin, ["usage", "--json"], {
          encoding: "utf8",
          timeout: Math.max(500, Number(timeoutMs) || DEFAULT_ENGINE_QUOTA_TIMEOUT_MS),
          windowsHide: true,
        }),
      timeoutMs,
      null
    );
    if (res.timedOut) {
      return { quotaStatus: "unavailable", groups: [], error: "timeout" };
    }
    if (res.error) {
      return {
        quotaStatus: "unavailable",
        groups: [],
        error: sanitizeQuotaText(res.error?.message || "agy usage failed", 160),
      };
    }
    const parsed = JSON.parse(String(res.value?.stdout || "{}").trim());
    const rawGroups = Array.isArray(parsed?.command?.data?.groups) ? parsed.command.data.groups : [];
    const groups = rawGroups.map((g) => ({
      name: sanitizeQuotaText(g.name || "", 80),
      description: sanitizeQuotaText(g.description || "", 120),
      buckets: (Array.isArray(g.buckets) ? g.buckets : []).map((b) => {
        const rem = Number.isFinite(Number(b.remaining_fraction))
          ? Math.max(0, Math.min(100, Math.round(Number(b.remaining_fraction) * 1000) / 10))
          : null;
        return {
          id: String(b.id || ""),
          name: sanitizeQuotaText(b.name || "", 80),
          window: sanitizeQuotaText(b.window || "", 40),
          remainingPercent: rem,
          usedPercent: rem !== null ? Math.round((100 - rem) * 10) / 10 : null,
          resetAt: String(b.reset_time || ""),
          description: sanitizeQuotaText(b.description || "", 120),
        };
      }),
    }));
    if (groups.length > 0) {
      return { quotaStatus: "ok", groups, error: "" };
    }
    return {
      quotaStatus: agProbe?.issue === "not_logged_in" ? "unauthenticated" : "unavailable",
      groups: [],
      error: "",
    };
  } catch (err) {
    return {
      quotaStatus: "unavailable",
      groups: [],
      error: sanitizeQuotaText(err?.message || "agy usage failed", 160),
    };
  }
}

function emptyUsageSummary(engine) {
  return {
    engine,
    sessionCount: 0,
    sessionsWithUsage: 0,
    latestModel: "",
    latestContextTokens: 0,
    contextWindow: 0,
    totalTokensObserved: 0,
    latestUpdatedAt: "",
  };
}

function mergeUsageSummary(base, localUsage) {
  if (!localUsage) return base;
  return {
    ...base,
    sessionCount: Math.max(Number(base.sessionCount || 0), Number(localUsage.sessionCount || 0)),
    latestModel: base.latestModel || localUsage.latestModel || "",
    latestContextTokens: Number(base.latestContextTokens || 0) || Number(localUsage.latestContextTokens || 0),
    totalTokensObserved:
      Number(base.totalTokensObserved || 0) > 0
        ? Number(base.totalTokensObserved)
        : Number(localUsage.totalTokensObserved || 0),
    latestUpdatedAt: base.latestUpdatedAt || localUsage.latestUpdatedAt || "",
  };
}

function normalizePercentValue(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function formatTierEntry(label, bucket) {
  const remainingPct = normalizePercentValue(bucket?.remainingPercent);
  const usedPct =
    normalizePercentValue(bucket?.usedPercent) ??
    (remainingPct !== null ? Math.round((100 - remainingPct) * 10) / 10 : null);
  return {
    label: sanitizeQuotaText(label || "quota", 64),
    remainingPct,
    usedPct,
    ...(bucket?.resetAt || bucket?.resetTime ? { resetAt: String(bucket.resetAt || bucket.resetTime) } : {}),
  };
}

export function formatCompactEngineQuota(item, { probe = null, generatedAt = "" } = {}) {
  const effectiveProbe = probe || null;
  const rawStatus = String(item?.quotaStatus || "");
  let status = "unavailable";
  if (rawStatus === "ok") {
    status = "ok";
  } else if (rawStatus === "unauthenticated" || effectiveProbe?.issue === "not_logged_in") {
    status = "unauthenticated";
  } else if (rawStatus === "third_party_only") {
    status = "third_party_only";
  }

  const tiers = [];
  if (Array.isArray(item?.groups) && item.groups.length > 0) {
    for (const grp of item.groups) {
      const grpTitle = String(grp?.name || grp?.label || grp?.id || "").trim();
      for (const b of Array.isArray(grp?.buckets) ? grp.buckets : []) {
        const bName = String(b?.name || b?.label || "").trim();
        const bWin = String(b?.window || "").trim();
        let lbl = "pool";
        if (grpTitle && bName && bName !== grpTitle) {
          lbl = bWin ? `${bName} (${bWin})` : bName;
        } else if (grpTitle && bWin && grpTitle !== bWin) {
          lbl = `${grpTitle} (${bWin})`;
        } else {
          lbl = bName || grpTitle || bWin || String(b?.id || "pool");
        }
        tiers.push(formatTierEntry(lbl, b));
      }
    }
  } else if (Array.isArray(item?.buckets) && item.buckets.length > 0) {
    for (const b of item.buckets) {
      const lbl = String(b?.window || b?.name || b?.label || b?.id || "quota").trim();
      tiers.push(formatTierEntry(lbl, b));
    }
  }

  const providers = (Array.isArray(item?.providers) ? item.providers : []).map((p) => {
    const pTiers =
      Array.isArray(p?.buckets) && p.buckets.length > 0
        ? p.buckets.map((b) => formatTierEntry(b.window || b.name || b.label || b.id || "quota", b))
        : null;
    return {
      id: sanitizeQuotaText(p.id || "", 64),
      name: sanitizeQuotaText(p.name || p.id || "", 64),
      sourceType: p.sourceType === "official" ? "official" : "third_party",
      ...(p.host ? { host: sanitizeQuotaText(p.host, 80) } : {}),
      ...(p.isDefault ? { isDefault: true } : {}),
      status: String(p.quotaStatus || "not_exposed"),
      ...(p.quotaText ? { quotaText: sanitizeQuotaText(p.quotaText, 48) } : {}),
      ...(Number(p.modelCount) > 0 ? { modelCount: Number(p.modelCount) } : {}),
      ...(pTiers ? { tiers: pTiers } : {}),
    };
  });

  const u = item?.usageSummary || {};
  const observed = {
    sessionCount: Number(u.sessionCount || 0),
    ...(u.latestModel ? { latestModel: sanitizeQuotaText(u.latestModel, 80) } : {}),
    ...(Number(u.latestContextTokens) > 0 ? { latestContextTokens: Number(u.latestContextTokens) } : {}),
    ...(Number(u.totalTokensObserved) > 0 ? { totalTokensObserved: Number(u.totalTokensObserved) } : {}),
  };

  return {
    status,
    updatedAt: String(generatedAt || item?.updatedAt || ""),
    ...(item?.planType ? { planType: sanitizeQuotaText(item.planType, 48) } : {}),
    tiers,
    providers,
    observed,
  };
}

export function createQuotaService({
  homeDir = os.homedir(),
  env = process.env,
  fetchFn = globalThis.fetch,
  execFileFn = execFileAsync,
  getProbes = () => [],
  getUsageSummaryMap = null,
  getCodexSnapshotUsage = null,
  cacheTtlMs = DEFAULT_QUOTA_CACHE_TTL_MS,
  refreshIntervalMs = DEFAULT_QUOTA_REFRESH_INTERVAL_MS,
  perEngineTimeoutMs = DEFAULT_ENGINE_QUOTA_TIMEOUT_MS,
  coldStartWaitMs = DEFAULT_AGENT_LIST_QUOTA_WAIT_MS,
  autoStart = true,
} = {}) {
  let cache = null;
  let inflight = null;
  let inflightForced = false;
  let seq = 0;
  let closed = false;
  let refreshTimer = null;

  let probesProvider = typeof getProbes === "function" ? getProbes : () => [];
  let usageSummaryProvider = typeof getUsageSummaryMap === "function" ? getUsageSummaryMap : null;
  let codexUsageProvider = typeof getCodexSnapshotUsage === "function" ? getCodexSnapshotUsage : null;

  function setProviders({ getProbes: nextProbes, getUsageSummaryMap: nextUsage, getCodexSnapshotUsage: nextCodex } = {}) {
    if (typeof nextProbes === "function") probesProvider = nextProbes;
    if (typeof nextUsage === "function") usageSummaryProvider = nextUsage;
    if (typeof nextCodex === "function") codexUsageProvider = nextCodex;
  }

  async function collectSnapshot() {
    const probesRaw = probesProvider() || [];
    const probeMap = new Map(probesRaw.map((p) => [p.engine, p]));
    const usageSummaryMap = usageSummaryProvider ? new Map(usageSummaryProvider()) : new Map();

    const agProbe = probeMap.get("antigravity");
    const zcodeProbe = probeMap.get("zcode");
    const opencodeProbe = probeMap.get("opencode");
    const engineFetchTimeoutMs = Math.min(DEFAULT_PROBE_TIMEOUT_MS, Math.max(50, perEngineTimeoutMs));

    const agNeedProbe = Boolean(agProbe?.installed || agProbe?.available);
    const [agWrapped, zcodeWrapped, opencodeWrapped] = await Promise.all([
      agNeedProbe
        ? runWithTimeout(
            () =>
              collectAntigravityQuota({
                agProbe,
                homeDir,
                env,
                timeoutMs: perEngineTimeoutMs,
                execFileFn,
              }),
            perEngineTimeoutMs,
            { quotaStatus: "unavailable", groups: [], error: "timeout" }
          )
        : Promise.resolve({
            value: {
              quotaStatus: agProbe?.issue === "not_logged_in" ? "unauthenticated" : "unavailable",
              groups: [],
              error: "",
            },
          }),
      runWithTimeout(
        () =>
          collectZCodeQuota({
            homeDir,
            env,
            fetchFn,
            timeoutMs: engineFetchTimeoutMs,
          }),
        perEngineTimeoutMs,
        {
          hasAnyConfig: false,
          quotaSupported: false,
          quotaStatus: "unavailable",
          error: "timeout",
          buckets: [],
          providers: [],
        }
      ),
      runWithTimeout(
        () =>
          collectOpenCodeQuota({
            homeDir,
            env,
            fetchFn,
            timeoutMs: engineFetchTimeoutMs,
          }),
        perEngineTimeoutMs,
        {
          hasAnyConfig: false,
          quotaSupported: false,
          quotaStatus: "unavailable",
          error: "timeout",
          buckets: [],
          providers: [],
        }
      ),
    ]);

    const agRes = agWrapped.value || { quotaStatus: "unavailable", groups: [], error: "timeout" };
    const zcodeQuota = zcodeWrapped.value || null;
    const opencodeQuota = opencodeWrapped.value || null;

    const codexRateData = readLatestCodexRateLimits(homeDir, 8);
    const codexSnapUsage = codexUsageProvider ? codexUsageProvider() : null;
    const effectiveCodexRl = codexRateData?.rateLimits || codexSnapUsage?.rateLimits || null;
    const codexBuckets = [];
    if (effectiveCodexRl?.primary) {
      codexBuckets.push({
        id: "codex-primary",
        window: effectiveCodexRl.primary.window,
        windowMinutes: effectiveCodexRl.primary.windowMinutes,
        usedPercent: effectiveCodexRl.primary.usedPercent,
        remainingPercent: effectiveCodexRl.primary.remainingPercent,
        resetAt: effectiveCodexRl.primary.resetAt,
      });
    }
    if (effectiveCodexRl?.secondary) {
      codexBuckets.push({
        id: "codex-secondary",
        window: effectiveCodexRl.secondary.window,
        windowMinutes: effectiveCodexRl.secondary.windowMinutes,
        usedPercent: effectiveCodexRl.secondary.usedPercent,
        remainingPercent: effectiveCodexRl.secondary.remainingPercent,
        resetAt: effectiveCodexRl.secondary.resetAt,
      });
    }

    const enginesOrder = ["antigravity", "codex", "claude", "droid", "dsh", "zcode", "opencode", "workbuddy", "gemini"];
    const seenEngines = new Set(enginesOrder);
    for (const eng of usageSummaryMap.keys()) {
      if (!seenEngines.has(eng)) {
        seenEngines.add(eng);
        enginesOrder.push(eng);
      }
    }
    for (const eng of probeMap.keys()) {
      if (!seenEngines.has(eng)) {
        seenEngines.add(eng);
        enginesOrder.push(eng);
      }
    }

    const items = enginesOrder
      .filter((eng) => {
        const p = probeMap.get(eng);
        const u = usageSummaryMap.get(eng);
        if (p?.installed || p?.available || (u && u.sessionCount > 0)) return true;
        if (eng === "zcode" && zcodeQuota?.hasAnyConfig && zcodeProbe !== undefined) return true;
        if (eng === "opencode" && opencodeQuota?.hasAnyConfig && opencodeProbe !== undefined) return true;
        return false;
      })
      .map((eng) => {
        const p = probeMap.get(eng);
        const u = usageSummaryMap.get(eng) || emptyUsageSummary(eng);
        const authIssue = p?.issue || null;

        if (eng === "antigravity") {
          return {
            engine: "antigravity",
            installed: Boolean(p?.installed),
            available: Boolean(p?.available),
            ...(authIssue ? { authIssue } : {}),
            quotaSupported: true,
            quotaStatus: agRes.quotaStatus || "unavailable",
            ...(agRes.error ? { error: agRes.error } : {}),
            groups: Array.isArray(agRes.groups) ? agRes.groups : [],
            usageSummary: u,
          };
        }

        if (eng === "codex") {
          const codexStatus =
            codexBuckets.length > 0
              ? "ok"
              : authIssue === "not_logged_in"
              ? "unauthenticated"
              : "unavailable";
          return {
            engine: "codex",
            installed: Boolean(p?.installed),
            available: Boolean(p?.available),
            ...(authIssue ? { authIssue } : {}),
            quotaSupported: true,
            quotaStatus: codexStatus,
            planType: effectiveCodexRl?.planType || "",
            credits: effectiveCodexRl?.credits || null,
            buckets: codexBuckets,
            usageSummary: u,
          };
        }

        if (eng === "zcode" && zcodeQuota) {
          return {
            engine: "zcode",
            installed: Boolean(p?.installed),
            available: Boolean(p?.available),
            ...(authIssue ? { authIssue } : {}),
            quotaSupported: Boolean(zcodeQuota.quotaSupported),
            quotaStatus: zcodeQuota.quotaStatus || "unavailable",
            ...(zcodeQuota.error ? { error: zcodeQuota.error } : {}),
            ...(zcodeQuota.planType ? { planType: zcodeQuota.planType } : {}),
            officialAuth: zcodeQuota.officialAuth,
            buckets: zcodeQuota.buckets || [],
            providers: zcodeQuota.providers || [],
            usageSummary: mergeUsageSummary(u, zcodeQuota.localUsage),
          };
        }

        if (eng === "opencode" && opencodeQuota) {
          return {
            engine: "opencode",
            installed: Boolean(p?.installed),
            available: Boolean(p?.available),
            ...(authIssue ? { authIssue } : {}),
            quotaSupported: Boolean(opencodeQuota.quotaSupported),
            quotaStatus: opencodeQuota.quotaStatus || "unavailable",
            ...(opencodeQuota.defaultModel ? { defaultModel: opencodeQuota.defaultModel } : {}),
            officialAuth: opencodeQuota.officialAuth,
            buckets: opencodeQuota.buckets || [],
            providers: opencodeQuota.providers || [],
            usageSummary: mergeUsageSummary(u, opencodeQuota.localUsage),
          };
        }

        return {
          engine: eng,
          installed: Boolean(p?.installed),
          available: Boolean(p?.available),
          ...(authIssue ? { authIssue } : {}),
          quotaSupported: false,
          quotaStatus: authIssue === "not_logged_in" ? "unauthenticated" : "not_exposed",
          usageSummary: u,
        };
      });

    return {
      generatedAt: new Date().toISOString(),
      engines: items,
    };
  }

  function startRefresh({ force = false } = {}) {
    if (closed) {
      return Promise.resolve(cache?.data || { generatedAt: new Date().toISOString(), engines: [] });
    }
    if (inflight && (!force || inflightForced)) {
      return inflight;
    }
    const generation = ++seq;
    const work = collectSnapshot().then((data) => {
      if (generation === seq && !closed) {
        cache = { at: Date.now(), data };
      }
      return cache && generation !== seq ? cache.data : data;
    });
    inflight = work;
    inflightForced = force;
    work
      .finally(() => {
        if (inflight === work) {
          inflight = null;
          inflightForced = false;
        }
      })
      .catch(() => {});
    return work;
  }

  async function getOverview({ refresh = false, forceRefresh = false } = {}) {
    const force = Boolean(refresh || forceRefresh);
    const now = Date.now();
    if (!force && cache && now - cache.at < cacheTtlMs) {
      return { ...cache.data, cacheHit: true };
    }
    const data = await startRefresh({ force });
    return { ...data, cacheHit: false };
  }

  function getCachedOverview() {
    if (!cache?.data) return null;
    return {
      ...cache.data,
      cacheHit: true,
      stale: Date.now() - cache.at >= cacheTtlMs,
    };
  }

  async function getOverviewWithinBudget({ maxWaitMs = coldStartWaitMs } = {}) {
    const now = Date.now();
    if (cache && now - cache.at < cacheTtlMs) {
      return { overview: cache.data, cacheHit: true, timedOut: false };
    }
    const refreshPromise = startRefresh({ force: false });
    const budget = Math.max(0, Number(maxWaitMs) || 0);
    if (budget === 0) {
      return { overview: cache?.data || null, cacheHit: Boolean(cache), timedOut: !cache };
    }
    let timer = null;
    try {
      const raced = await Promise.race([
        refreshPromise.then((data) => ({ ok: true, data })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ ok: false }), budget);
          timer.unref?.();
        }),
      ]);
      if (raced.ok) {
        return { overview: raced.data, cacheHit: false, timedOut: false };
      }
      return { overview: cache?.data || null, cacheHit: Boolean(cache), timedOut: true };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function getCompactQuotaMap({ maxWaitMs = coldStartWaitMs } = {}) {
    const { overview } = await getOverviewWithinBudget({ maxWaitMs });
    const probesRaw = probesProvider() || [];
    const probeMap = new Map(probesRaw.map((p) => [p.engine, p]));
    const out = new Map();
    if (overview && Array.isArray(overview.engines)) {
      for (const item of overview.engines) {
        out.set(
          item.engine,
          formatCompactEngineQuota(item, {
            probe: probeMap.get(item.engine) || null,
            generatedAt: overview.generatedAt || "",
          })
        );
      }
    }
    for (const p of probesRaw) {
      if (!out.has(p.engine)) {
        out.set(p.engine, {
          status: p.issue === "not_logged_in" ? "unauthenticated" : "unavailable",
          updatedAt: overview?.generatedAt || "",
          tiers: [],
          providers: [],
          observed: { sessionCount: 0 },
        });
      }
    }
    return out;
  }

  function warm() {
    if (closed) return Promise.resolve(null);
    return startRefresh({ force: false }).catch(() => null);
  }

  function startBackgroundRefresh() {
    if (closed || refreshTimer || !(refreshIntervalMs > 0)) return;
    refreshTimer = setInterval(() => {
      if (closed) return;
      void startRefresh({ force: false }).catch(() => {});
    }, refreshIntervalMs);
    refreshTimer.unref?.();
  }

  function close() {
    closed = true;
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  if (autoStart) {
    startBackgroundRefresh();
  }

  return {
    getOverview,
    getCachedOverview,
    getOverviewWithinBudget,
    getCompactQuotaMap,
    warm,
    startBackgroundRefresh,
    setProviders,
    close,
  };
}
