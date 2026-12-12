import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ACP_PROTOCOL_VERSION, createAcpClient } from "./acp-client.js";
import { findNvmAndNpmGlobalDirs, resolveExecutableWithOrigin } from "./availability.js";

const PLATFORM = os.platform();

/**
 * Standard ACP Agent catalog aligned with the official ACP Registry
 * (https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json)
 * and official CLI flags.
 */
export const ACP_AGENT_CATALOG = Object.freeze([
  {
    engine: "antigravity",
    registryId: "antigravity-acp",
    label: "Antigravity",
    binNames: ["agy"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["ag", "antigravity-acp"],
    coreEngine: true,
    extraPaths({ home, env, platform }) {
      const localAppData = env?.LOCALAPPDATA || path.join(home, "AppData", "Local");
      return [
        env?.AGY_BIN || "",
        ...(platform === "win32"
          ? [path.join(localAppData, "agy", "bin", "agy.exe")]
          : [path.join(home, ".local", "bin", "agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"]),
      ];
    },
  },
  {
    engine: "gemini",
    registryId: "gemini",
    label: "Gemini CLI",
    binNames: ["gemini"],
    npmPackages: ["@google/gemini-cli"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["gemini-cli"],
    coreEngine: true,
  },
  {
    engine: "cursor",
    registryId: "cursor",
    label: "Cursor",
    binNames: ["cursor-agent"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["cursor-agent"],
    coreEngine: true,
  },
  {
    engine: "opencode",
    registryId: "opencode",
    label: "OpenCode",
    binNames: ["opencode"],
    npmPackages: ["opencode-ai"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["opencode-v2"],
    coreEngine: true,
    extraPaths({ home, platform }) {
      return [
        path.join(home, ".opencode", "bin", platform === "win32" ? "opencode.exe" : "opencode"),
        ...(platform === "darwin" ? ["/Applications/OpenCode.app/Contents/Resources/bin/opencode"] : []),
      ];
    },
  },
  {
    engine: "workbuddy",
    registryId: "codebuddy-code",
    label: "WorkBuddy",
    binNames: ["codebuddy", "cbc"],
    npmPackages: ["@tencent-ai/codebuddy-code"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["codebuddy", "codebuddy-code", "cbc"],
    coreEngine: true,
  },
  {
    engine: "claude",
    registryId: "claude-acp",
    label: "Claude Code",
    binNames: ["claude-agent-acp"],
    npmPackages: ["@agentclientprotocol/claude-agent-acp"],
    acpArgs: [],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["claude-acp", "claude-agent-acp"],
    coreEngine: true,
  },
  {
    engine: "codex",
    registryId: "codex-acp",
    label: "Codex",
    binNames: ["codex-acp"],
    npmPackages: ["@agentclientprotocol/codex-acp"],
    acpArgs: [],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["codex-acp"],
    coreEngine: true,
  },
  {
    engine: "kimi",
    registryId: "kimi",
    label: "Kimi",
    binNames: ["kimi", "kimi-code"],
    npmPackages: ["@moonshot-ai/kimi-code"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["kimi-code"],
    coreEngine: true,
  },
  {
    engine: "qwen-code",
    registryId: "qwen-code",
    label: "Qwen Code",
    binNames: ["qwen-code", "qwen"],
    npmPackages: ["@qwen-code/qwen-code"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["qwen", "qwen_code"],
    coreEngine: true,
  },
  {
    engine: "droid",
    registryId: "droid",
    label: "Droid",
    binNames: ["droid"],
    acpArgs: ["exec", "--output-format", "acp"],
    acpEnv: {
      DROID_DISABLE_AUTO_UPDATE: "true",
      FACTORY_DROID_AUTO_UPDATE_ENABLED: "false",
    },
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["factory-droid", "factory"],
    coreEngine: true,
    extraPaths({ home, env, platform }) {
      const localAppData = env?.LOCALAPPDATA || path.join(home, "AppData", "Local");
      return [
        env?.DROID_BIN || "",
        ...(platform === "win32"
          ? [
              path.join(home, "bin", "droid.exe"),
              path.join(home, ".local", "bin", "droid.exe"),
              path.join(home, ".factory", "bin", "droid.exe"),
              path.join(localAppData, "Factory", "droid.exe"),
            ]
          : [
              path.join(home, ".local", "bin", "droid"),
              path.join(home, ".factory", "bin", "droid"),
              "/opt/homebrew/bin/droid",
              "/usr/local/bin/droid",
            ]),
      ];
    },
  },
  {
    engine: "auggie",
    registryId: "auggie",
    label: "Auggie CLI",
    binNames: ["auggie"],
    npmPackages: ["@augmentcode/auggie"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
  },
  {
    engine: "cline",
    registryId: "cline",
    label: "Cline",
    binNames: ["cline"],
    npmPackages: ["cline"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
  },
  {
    engine: "github-copilot-cli",
    registryId: "github-copilot-cli",
    label: "GitHub Copilot",
    binNames: ["copilot"],
    npmPackages: ["@github/copilot"],
    acpArgs: ["--acp", "--stdio"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["copilot"],
    coreEngine: false,
  },
  {
    engine: "qoder",
    registryId: "qoder",
    label: "Qoder CLI",
    binNames: ["qoder", "qodercli"],
    npmPackages: ["@qoder-ai/qodercli"],
    acpArgs: ["--acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["qodercli"],
    coreEngine: false,
  },
  {
    engine: "kiro",
    registryId: "kiro",
    label: "Kiro CLI",
    binNames: ["kiro-cli"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: ["kiro-cli"],
    coreEngine: false,
  },
  {
    engine: "goose",
    registryId: "goose",
    label: "Goose",
    binNames: ["goose"],
    acpArgs: ["acp"],
    protocolVersion: ACP_PROTOCOL_VERSION,
    aliases: [],
    coreEngine: false,
  },
]);

const CATALOG_BY_KEY = new Map();
for (const def of ACP_AGENT_CATALOG) {
  CATALOG_BY_KEY.set(def.engine.toLowerCase(), def);
  CATALOG_BY_KEY.set(def.registryId.toLowerCase(), def);
  for (const alias of def.aliases || []) {
    CATALOG_BY_KEY.set(String(alias).toLowerCase(), def);
  }
}

/**
 * Look up an ACP agent definition by canonical engine name, registry ID, or alias.
 */
export function resolveAcpAgentDefinition(engineOrId) {
  const key = String(engineOrId || "").trim().toLowerCase();
  if (!key) return null;
  return CATALOG_BY_KEY.get(key) || null;
}

function findNpmPackageBinEntry(pkgNames = [], { env = process.env, home = os.homedir(), platform = PLATFORM } = {}) {
  if (!Array.isArray(pkgNames) || pkgNames.length === 0) return "";
  const baseDirs = findNvmAndNpmGlobalDirs({ env, home, platform });
  const candidateRoots = [];
  for (const dir of baseDirs) {
    candidateRoots.push(path.join(dir, "node_modules"));
    candidateRoots.push(path.join(path.dirname(dir), "lib", "node_modules"));
  }
  for (const root of candidateRoots) {
    if (!existsSync(root)) continue;
    for (const pkgName of pkgNames) {
      const pkgDir = path.join(root, pkgName);
      const pkgPath = path.join(pkgDir, "package.json");
      if (!existsSync(pkgPath)) continue;
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const rel = typeof pkg.bin === "string" ? pkg.bin : Object.values(pkg.bin || {})[0];
        if (rel) {
          const entry = path.resolve(pkgDir, rel);
          if (existsSync(entry)) return entry;
        }
      } catch {}
    }
  }
  return "";
}

function formatAcpCommandString(bin, acpArgs = []) {
  if (!bin) return "";
  const needsNodePrefix = /\.(?:cjs|mjs|js)$/i.test(bin);
  const parts = needsNodePrefix ? ["node", bin, ...acpArgs] : [bin, ...acpArgs];
  return parts
    .map((part) => (/\s/.test(part) ? `"${part}"` : part))
    .join(" ");
}

/**
 * Detect whether a specific ACP agent binary/package is installed locally.
 * Pure filesystem/PATH check (never spawns child processes).
 */
export function detectAcpAgent(
  engineOrDef,
  {
    env = process.env,
    home = os.homedir(),
    platform = PLATFORM,
    executableOverride = "",
    allowEverything = false,
  } = {}
) {
  const def = typeof engineOrDef === "string" ? resolveAcpAgentDefinition(engineOrDef) : engineOrDef;
  if (!def) {
    return {
      engine: String(engineOrDef || ""),
      registryId: "",
      label: String(engineOrDef || ""),
      acpSupported: false,
      acpCommand: "",
      acpBin: "",
      acpArgs: [],
      acpEnv: {},
      protocolVersion: null,
      onPath: false,
      source: "none",
    };
  }

  let resolvedBin = "";
  let onPath = false;
  let source = "none";

  const override = String(executableOverride || "").trim();
  if (override && existsSync(override)) {
    const base = path.basename(override, path.extname(override)).toLowerCase();
    const matchesDef = (def.binNames || []).some((b) => b.toLowerCase() === base);
    if (matchesDef) {
      resolvedBin = override;
      onPath = true;
      source = "override";
    }
  }

  if (!resolvedBin) {
    const extras = typeof def.extraPaths === "function" ? def.extraPaths({ home, env, platform }) : [];
    const hit = resolveExecutableWithOrigin(def.binNames || [], extras, {
      env,
      home,
      platform,
      allowEverything,
    });
    if (hit.path) {
      resolvedBin = hit.path;
      onPath = Boolean(hit.onPath);
      source = hit.source || "path";
    }
  }

  if (!resolvedBin && Array.isArray(def.npmPackages) && def.npmPackages.length > 0) {
    const pkgEntry = findNpmPackageBinEntry(def.npmPackages, { env, home, platform });
    if (pkgEntry) {
      resolvedBin = pkgEntry;
      onPath = false;
      source = "npm_package";
    }
  }

  const acpSupported = Boolean(resolvedBin);
  const acpArgs = Array.isArray(def.acpArgs) ? [...def.acpArgs] : [];
  const acpEnv = def.acpEnv && typeof def.acpEnv === "object" ? { ...def.acpEnv } : {};
  return {
    engine: def.engine,
    registryId: def.registryId,
    label: def.label || def.engine,
    acpSupported,
    acpCommand: acpSupported ? formatAcpCommandString(resolvedBin, acpArgs) : "",
    acpBin: resolvedBin,
    acpArgs,
    acpEnv,
    protocolVersion: acpSupported ? def.protocolVersion || ACP_PROTOCOL_VERSION : null,
    onPath,
    source,
  };
}

/**
 * Detect all locally installed (and core) ACP-capable agents.
 */
export function detectAllAcpAgents(options = {}) {
  const results = [];
  for (const def of ACP_AGENT_CATALOG) {
    const info = detectAcpAgent(def, options);
    if (def.coreEngine || info.acpSupported) {
      results.push({ ...info, coreEngine: Boolean(def.coreEngine) });
    }
  }
  return results;
}

/**
 * Attach standard ACP capability metadata onto a provider probe record.
 */
export function enrichProbeWithAcp(probe, options = {}) {
  if (!probe || typeof probe !== "object") return probe;
  if (typeof probe.acpSupported === "boolean" && probe.acpCommand !== undefined && probe.protocolVersion !== undefined) {
    return probe;
  }
  const detected = detectAcpAgent(probe.engine, {
    ...options,
    executableOverride: options.executableOverride || probe.executable || "",
  });
  return {
    ...probe,
    acpSupported: Boolean(detected.acpSupported),
    acpCommand: detected.acpCommand || "",
    protocolVersion: detected.acpSupported ? detected.protocolVersion : null,
    ...(detected.registryId ? { acpRegistryId: detected.registryId } : {}),
  };
}

/**
 * Perform an explicit live ACP `initialize` handshake against an agent for diagnostics.
 */
export async function probeAcpHandshake(
  engineOrDef,
  { cwd = process.cwd(), env = process.env, home = os.homedir(), timeoutMs = 8000 } = {}
) {
  const info = detectAcpAgent(engineOrDef, { env, home });
  if (!info.acpSupported || !info.acpBin) {
    return {
      ok: false,
      engine: info.engine,
      acpSupported: false,
      error: `ACP binary for '${info.engine}' not found.`,
    };
  }
  const client = createAcpClient({
    command: info.acpBin,
    args: info.acpArgs,
    cwd,
    env: info.acpEnv && Object.keys(info.acpEnv).length > 0 ? { ...env, ...info.acpEnv } : env,
    requestTimeoutMs: timeoutMs,
  });
  try {
    await client.start();
    const init = await client.initialize({ timeoutMs });
    return {
      ok: true,
      engine: info.engine,
      registryId: info.registryId,
      acpSupported: true,
      acpCommand: info.acpCommand,
      protocolVersion: init.protocolVersion,
      agentInfo: init.agentInfo,
      agentCapabilities: init.agentCapabilities,
      authMethods: init.authMethods,
    };
  } finally {
    await client.close();
  }
}
