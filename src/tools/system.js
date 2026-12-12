import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { childEnvironment, platformLabel } from "../core/config.js";
import { buildDefaultHints, discoverLocalSkills, loadGuideState } from "../core/context-discovery.js";
import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta, truncateText } from "../core/protocol.js";
import {
  buildMcpRuntimeInfo,
  consumeJustUpdatedForMcp,
  getUnifiedUpdateStatus,
  invokeSelfUpdate,
} from "../core/updater-client.js";

import {
  normalizeDefaultShell,
  resetShellDetectionCache,
  resolveActiveShellInfo,
  resolveCmdBinary,
  resolveGitBashBinary,
  resolvePosixShellBinary,
  resolvePowerShellBinary,
} from "../core/shell-resolve.js";

const execFileAsync = promisify(execFile);

export {
  resetShellDetectionCache,
  resolveActiveShellInfo,
  resolveCmdBinary,
  resolveGitBashBinary,
  resolvePowerShellBinary,
};

function killSpawnedTree(child, platform) {
  const pid = child?.pid;
  if (!pid) return;
  if (platform === "win32") {
    try {
      spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 4000,
      });
    } catch {
      try { child.kill("SIGKILL"); } catch {}
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch {}
  }
}

function spawnCollected(bin, args, { cwd, env, timeoutMs, maxOutputChars, platform }) {
  return new Promise((resolve, reject) => {
    const maxBytes = Math.max(maxOutputChars * 4, 1024 * 1024);
    const detached = platform !== "win32";
    const child = spawn(bin, args, {
      cwd,
      env,
      detached,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let totalOutBytes = 0;
    let totalErrBytes = 0;
    let timedOut = false;

    child.stdout?.on("data", (chunk) => {
      totalOutBytes += chunk.length;
      if (outLen < maxBytes) {
        const take = Math.min(chunk.length, maxBytes - outLen);
        outChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
        outLen += take;
      }
    });
    child.stderr?.on("data", (chunk) => {
      totalErrBytes += chunk.length;
      if (errLen < maxBytes) {
        const take = Math.min(chunk.length, maxBytes - errLen);
        errChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
        errLen += take;
      }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killSpawnedTree(child, platform);
    }, timeoutMs);

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      const stdoutRaw = Buffer.concat(outChunks).toString("utf8");
      const stderrRaw = Buffer.concat(errChunks).toString("utf8");
      const outTrunc = truncateText(stdoutRaw, maxOutputChars);
      if (totalOutBytes > outLen) {
        outTrunc.truncated = true;
        outTrunc.bytesDropped = totalOutBytes - outLen;
      }
      const errTrunc = truncateText(
        timedOut && !stderrRaw ? `Command timed out after ${timeoutMs}ms.` : stderrRaw,
        maxOutputChars
      );
      if (totalErrBytes > errLen) {
        errTrunc.truncated = true;
        errTrunc.bytesDropped = totalErrBytes - errLen;
      }
      resolve({
        exitCode: timedOut ? 124 : typeof code === "number" ? code : 1,
        timedOut,
        ...(totalOutBytes > outLen || totalErrBytes > errLen ? { bufferTruncated: true } : {}),
        stdout: outTrunc,
        stderr: errTrunc,
      });
    });
  });
}

export async function runPowerShell(
  script,
  { config, cwd, timeoutMs, env = {}, sta = false, edition = "auto" } = {}
) {
  if (config.state.platform !== "win32") {
    throw new Error("PowerShell automation is only supported on Windows. Use run_shell on macOS/Linux.");
  }
  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);
  const workDir = cwd || config.state.allowedRoots[0] || config.state.cwd;
  const prefer = edition === "powershell" ? "powershell" : edition === "pwsh" ? "pwsh" : "auto";
  const psInfo = resolvePowerShellBinary({ prefer });
  if (!psInfo.available || !psInfo.bin) {
    throw new Error(
      prefer === "pwsh"
        ? "PowerShell 7 (pwsh.exe) is not available on this machine."
        : "PowerShell binary is not available on this machine."
    );
  }

  const mergedEnv = {
    ...childEnvironment(),
    PYTHONIOENCODING: "utf-8",
    ...env,
  };

  // Write script to a temporary UTF-8 BOM .ps1 file so both pwsh 7 and powershell 5.1 parse Unicode/Chinese
  // losslessly while console stdout/stderr remains BOM-less UTF-8 and cmdlets default to utf8 encoding.
  const tempScriptPath = path.join(os.tmpdir(), `local-mcp-ps-${randomUUID()}.ps1`);
  mergedEnv.__LOCAL_MCP_PS1 = tempScriptPath;
  const bomScript = `\uFEFF${String(script ?? "")}\r\n`;
  await writeFile(tempScriptPath, bomScript, "utf8");

  const bootstrap =
    "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false); " +
    "$PSDefaultParameterValues['*:Encoding'] = 'utf8'; " +
    "$global:LASTEXITCODE = 0; " +
    "& $env:__LOCAL_MCP_PS1; " +
    "if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }";

  const args = [
    ...(sta ? ["-STA"] : []),
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    bootstrap,
  ];

  try {
    const res = await spawnCollected(psInfo.bin, args, {
      cwd: workDir,
      env: mergedEnv,
      timeoutMs: effectiveTimeout,
      maxOutputChars: config.state.maxCommandOutputChars,
      platform: "win32",
    });
    return {
      shell: psInfo.edition,
      cwd: workDir,
      ...res,
    };
  } finally {
    await rm(tempScriptPath, { force: true }).catch(() => {});
  }
}

export async function runCmdShell(script, { config, cwd, timeoutMs, env = {} } = {}) {
  if (config.state.platform !== "win32") {
    throw new Error("CMD shell is only supported on Windows.");
  }
  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);
  const workDir = cwd || config.state.allowedRoots[0] || config.state.cwd;
  const cmdInfo = resolveCmdBinary();
  const mergedEnv = {
    ...childEnvironment(),
    PYTHONIOENCODING: "utf-8",
    ...env,
  };

  const tempScriptPath = path.join(os.tmpdir(), `local-mcp-cmd-${randomUUID()}.cmd`);
  const body = String(script ?? "").replace(/\r?\n/g, "\r\n");
  await writeFile(tempScriptPath, `@echo off\r\nchcp 65001 >nul\r\n${body}\r\n`, "utf8");

  try {
    const res = await spawnCollected(cmdInfo.bin, ["/d", "/c", tempScriptPath], {
      cwd: workDir,
      env: mergedEnv,
      timeoutMs: effectiveTimeout,
      maxOutputChars: config.state.maxCommandOutputChars,
      platform: "win32",
    });
    return {
      shell: "cmd",
      cwd: workDir,
      ...res,
    };
  } finally {
    await rm(tempScriptPath, { force: true }).catch(() => {});
  }
}

export async function runGitBashShell(script, { config, cwd, timeoutMs, env = {} } = {}) {
  if (config.state.platform !== "win32") {
    throw new Error("Git Bash shell override is only supported on Windows.");
  }
  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);
  const workDir = cwd || config.state.allowedRoots[0] || config.state.cwd;
  const gbInfo = resolveGitBashBinary();
  if (!gbInfo.available || !gbInfo.bin) {
    throw new Error("Git Bash (bash.exe) was not found. Install Git for Windows or choose another default shell.");
  }

  const baseEnv = childEnvironment();
  const mergedEnv = {
    ...baseEnv,
    LANG: baseEnv.LANG || "en_US.UTF-8",
    PYTHONIOENCODING: "utf-8",
    LOCAL_MCP_WORKDIR: workDir,
    ...env,
  };

  // Run as a non-login UTF-8 script file to avoid Windows CreateProcess quote mangling and /etc/post-install warnings.
  const tempScriptPath = path.join(os.tmpdir(), `local-mcp-sh-${randomUUID()}.sh`);
  const body = String(script ?? "").replace(/\r\n/g, "\n");
  await writeFile(tempScriptPath, `cd "$LOCAL_MCP_WORKDIR" || exit 1\n${body}\n`, "utf8");

  try {
    const res = await spawnCollected(gbInfo.bin, [tempScriptPath], {
      cwd: workDir,
      env: mergedEnv,
      timeoutMs: effectiveTimeout,
      maxOutputChars: config.state.maxCommandOutputChars,
      platform: "win32",
    });
    return {
      shell: "gitbash",
      cwd: workDir,
      ...res,
    };
  } finally {
    await rm(tempScriptPath, { force: true }).catch(() => {});
  }
}

export async function runPosixShell(script, { config, cwd, timeoutMs, env = {} } = {}) {
  const effectiveTimeout = Math.min(Math.max(Number(timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);
  const workDir = cwd || config.state.allowedRoots[0] || config.state.cwd;
  const { bin, shell } = resolvePosixShellBinary();
  const baseEnv = childEnvironment();
  const mergedEnv = {
    ...baseEnv,
    LANG: baseEnv.LANG || "en_US.UTF-8",
    PYTHONIOENCODING: "utf-8",
    LOCAL_MCP_WORKDIR: workDir,
    ...env,
  };

  const wrappedScript = `cd "$LOCAL_MCP_WORKDIR" || exit 1\n${String(script ?? "")}`;
  const res = await spawnCollected(bin, ["-lc", wrappedScript], {
    cwd: workDir,
    env: mergedEnv,
    timeoutMs: effectiveTimeout,
    maxOutputChars: config.state.maxCommandOutputChars,
    platform: config.state.platform,
  });
  return {
    shell,
    cwd: workDir,
    ...res,
  };
}

export function createSystemTools({ config, auth, agentHub = null, getToolMeta = null, onToolsChanged = null }) {
  const buildRuntime = (authContext) => {
    const meta = typeof getToolMeta === "function" ? getToolMeta(authContext) : { toolCount: 0, toolsHash: "" };
    return buildMcpRuntimeInfo({
      config,
      toolCount: meta?.toolCount || 0,
      toolsHash: meta?.toolsHash || "",
      authContext,
    });
  };

  return [
    {
      name: "computer_status",
      title: "Computer status",
      description: "Return server status, roots, capabilities, GUIDE.md rules, and skills.",
      inputSchema: {
        type: "object",
        properties: {
          includeSkillDetails: { type: "boolean", description: "Include full skill descriptions." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Checking LocalMCP status", "LocalMCP status ready"),
      async handler(args, { authContext }) {
        auth.requireReadAuth(authContext);
        const guide = loadGuideState(config.state.guideFilePath);
        const rawSkills = discoverLocalSkills({
          primarySkillDir: config.state.primarySkillDir,
          disabledSkills: config.state.disabledSkills || [],
          pinnedSkills: config.state.pinnedSkills || [],
          useCache: true,
        });
        const localSkills = {
          activeDirectory: rawSkills.activeDirectory,
          totalCount: rawSkills.skills.length,
          directories: rawSkills.directories.map((d) => ({
            id: d.id,
            label: d.label,
            path: d.path,
            skillCount: d.skillCount,
          })),
          skills: args?.includeSkillDetails
            ? rawSkills.skills
            : rawSkills.skills.map((s) => s.name),
          mostRecentSkill: rawSkills.mostRecentSkill,
        };
        const mcpRuntime = buildRuntime(authContext);
        const unifiedUpdate = getUnifiedUpdateStatus({ config, agentHub });
        const upgradeSummary = unifiedUpdate.updateInfo;
        const justUpdated = consumeJustUpdatedForMcp({ config });
        const shellInfo = resolveActiveShellInfo(config.state);
        const payload = {
          name: config.state.serverName,
          deviceId: config.state.deviceId || "",
          version: config.state.version,
          platform: config.state.platform,
          platformLabel: platformLabel(config.state.platform),
          arch: process.arch,
          hostname: os.hostname(),
          cwd: config.state.cwd,
          allowedRoots: config.state.allowedRoots,
          defaultShell: shellInfo.defaultShell,
          activeShell: shellInfo.activeShell,
          shellVersion: shellInfo.shellVersion,
          capabilities: config.getCapabilities(),
          guide: {
            path: guide.path,
            exists: guide.exists,
            rules: guide.rules,
            ...(Number.isFinite(guide.totalRules) ? { totalRules: guide.totalRules } : {}),
            ...(guide.truncated ? { truncated: true } : {}),
            ...(guide.error ? { error: guide.error } : {}),
          },
          localSkills,
          mcpRuntime,
          update: {
            state: unifiedUpdate.state,
            policy: unifiedUpdate.policy,
            autoUpdate: upgradeSummary.autoUpdate,
            notifyAgentOnUpdate: unifiedUpdate.notifyAgentOnUpdate,
            lastNotifiedVersion: unifiedUpdate.lastNotifiedVersion,
            activeTaskCount: unifiedUpdate.activeTaskCount,
            justUpdated,
            currentVersion: upgradeSummary.currentVersion,
            latestVersion: upgradeSummary.latestVersion,
            updateType: upgradeSummary.updateType,
            requiresRestart: upgradeSummary.requiresRestart,
            summary: upgradeSummary.summary,
            highlights: upgradeSummary.highlights,
            urgency: upgradeSummary.urgency,
            publishedAt: upgradeSummary.publishedAt,
            releaseUrl: upgradeSummary.releaseUrl,
            hasUpdate: upgradeSummary.hasUpdate,
            readyToApply: upgradeSummary.readyToApply,
            updateMode: upgradeSummary.updateMode,
            notes: upgradeSummary.notes,
            checkedAt: upgradeSummary.checkedAt,
          },
          caller: authContext?.caller || null,
          hints: buildDefaultHints(config.state.platform, config.state.uiLanguage || "auto", shellInfo),
          uptimeSeconds: Math.round(process.uptime()),
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "self_update",
      title: "Self update LocalMCP",
      description: "Inspect/configure update state, policy, or agent notices; check, apply, or reload.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["status", "check", "apply", "reload", "configure"],
            description: "status|check|apply|reload|configure",
          },
          policy: {
            type: "string",
            enum: ["notify_only", "disabled"],
          },
          notify_agent_on_update: {
            type: "boolean",
            description: "Toggle 1-time agent update notice.",
          },

          force: {
            type: "boolean",
            description: "Force apply.",
          },
          control_pin: { type: "string" },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: true },
      _meta: toolMeta("Managing LocalMCP self-update", "LocalMCP self-update handled", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const action = typeof args?.action === "string" ? args.action : "status";
        const hasPolicyArg = typeof args?.policy === "string";
        const hasNotifyArg = typeof args?.notify_agent_on_update === "boolean";
        if (
          action === "apply" ||
          action === "reload" ||
          action === "configure" ||
          hasPolicyArg ||
          hasNotifyArg
        ) {
          auth.requireControlAuth(args.control_pin, authContext);
        } else {
          auth.requireReadAuth(authContext);
        }
        const mcpRuntime = buildRuntime(authContext);
        const payload = await invokeSelfUpdate(action, {
          currentVersion: config.state.version,
          config,
          agentHub,
          mcpRuntime,
          policyArg: hasPolicyArg ? args.policy : undefined,
          notifyAgentOnUpdateArg: hasNotifyArg ? args.notify_agent_on_update : undefined,
          force: Boolean(args?.force),
          onToolsChanged,
          onMeshRefresh: async () => {
            const { autoSyncMesh } = await import("../core/mesh.js");
            const { createDefaultProviders } = await import("../agents/providers.js");
            const detectedEngines = new Set(
              Array.from(createDefaultProviders().values(), (p) => p.probe())
                .filter((a) => a.installed || a.running)
                .map((a) => a.engine)
            );
            const res = autoSyncMesh(
              config.state.primarySkillDir,
              os.homedir(),
              detectedEngines,
              config.state.uiLanguage || "auto",
              {
                version: config.state.version,
                localPort: config.state.port,
                platform: config.state.platform,
                permissions: {
                  ALLOW_WRITES: config.state.allowWrites,
                  ALLOW_SHELL: config.state.allowShell,
                  ALLOW_SCREENSHOT: config.state.allowScreenshot,
                  ALLOW_OPEN: config.state.allowOpen,
                  ALLOW_GUI: config.state.allowGui,
                  ALLOW_APPLESCRIPT: config.state.allowAppleScript,
                  ALLOW_AGENTS: config.state.allowAgents,
                },
              }
            );
            return Boolean(res?.ok);
          },
        });
        if (action === "status" && payload?.justUpdated) {
          consumeJustUpdatedForMcp({ config });
        }
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "run_shell",
      title: "Run shell",
      description: "Run shell script in allowed roots.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", minLength: 1 },
          cwd: { type: "string" },
          workdir: { type: "string", description: "cwd alias." },
          shell: {
            type: "string",
            enum: ["auto", "pwsh", "powershell", "cmd", "gitbash"],
          },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
          control_pin: { type: "string" },
        },
        required: ["command"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running shell command", "Shell command finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability(
          "ALLOW_SHELL + ALLOW_UNSAFE_SHELL",
          config.state.allowShell && config.state.allowUnsafeShell,
          args.control_pin,
          authContext
        );
        const rawCwd = args.cwd || args.workdir || config.state.allowedRoots[0] || ".";
        const workDir = await config.resolveAllowedPath(rawCwd, { mustExist: true });
        const script = String(args.command || "");
        const requestedShell = args.shell !== undefined
          ? normalizeDefaultShell(args.shell)
          : normalizeDefaultShell(config.state.defaultShell);

        let payload;
        if (config.state.platform !== "win32") {
          if (args.shell !== undefined && requestedShell !== "auto") {
            throw new Error(`Shell "${requestedShell}" is only supported on Windows.`);
          }
          payload = await runPosixShell(script, { config, cwd: workDir, timeoutMs: args.timeoutMs });
        } else if (requestedShell === "gitbash") {
          payload = await runGitBashShell(script, { config, cwd: workDir, timeoutMs: args.timeoutMs });
        } else if (requestedShell === "cmd") {
          payload = await runCmdShell(script, { config, cwd: workDir, timeoutMs: args.timeoutMs });
        } else if (requestedShell === "powershell" || requestedShell === "pwsh") {
          payload = await runPowerShell(script, { config, cwd: workDir, timeoutMs: args.timeoutMs, edition: requestedShell });
        } else {
          const active = resolveActiveShellInfo(config.state, { shellOverride: "auto" });
          if (active.activeShell === "cmd") {
            payload = await runCmdShell(script, { config, cwd: workDir, timeoutMs: args.timeoutMs });
          } else {
            payload = await runPowerShell(script, {
              config,
              cwd: workDir,
              timeoutMs: args.timeoutMs,
              edition: active.activeShell === "powershell" ? "powershell" : "pwsh",
            });
          }
        }
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "run_command",
      title: "Run command",
      description: "Run executable argv array without shell in allowed roots.",
      inputSchema: {
        type: "object",
        properties: {
          command: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            description: "Argv array.",
          },
          cwd: { type: "string" },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
          control_pin: { type: "string" },
        },
        required: ["command"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running local command", "Local command finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_SHELL", config.state.allowShell, args.control_pin, authContext);
        if (!Array.isArray(args.command) || args.command.length === 0) {
          throw new Error("command must be a non-empty array of strings.");
        }
        const [executable, ...cmdArgs] = args.command.map(String);
        if (!config.state.allowUnsafeShell && !config.state.safeExecutables.has(executable)) {
          throw new Error(`Executable "${executable}" is not in SAFE_EXECUTABLES. Enable ALLOW_UNSAFE_SHELL=1 for trusted sessions.`);
        }
        const workDir = await config.resolveAllowedPath(args.cwd || config.state.allowedRoots[0] || ".", { mustExist: true });
        const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 120000);

        let result;
        try {
          const out = await execFileAsync(executable, cmdArgs, {
            cwd: workDir,
            timeout: timeoutMs,
            maxBuffer: Math.max(config.state.maxCommandOutputChars * 4, 1024 * 1024),
            env: childEnvironment(),
          });
          result = {
            command: args.command,
            cwd: workDir,
            exitCode: 0,
            stdout: truncateText(out.stdout ?? "", config.state.maxCommandOutputChars),
            stderr: truncateText(out.stderr ?? "", config.state.maxCommandOutputChars),
          };
        } catch (error) {
          if (error && typeof error === "object" && "stdout" in error) {
            const timedOut = Boolean(error.killed || error.code === "ETIMEDOUT");
            const bufferTruncated = error.code === "ERR_CHILD_PROCESS_MAXBUFFER_EXCEEDED";
            const fallbackStderr =
              error.stderr ||
              (timedOut ? `Command timed out after ${timeoutMs}ms.` : String(error.message ?? ""));
            result = {
              command: args.command,
              cwd: workDir,
              exitCode: timedOut ? 124 : typeof error.code === "number" ? error.code : 1,
              ...(timedOut ? { timedOut: true } : {}),
              ...(bufferTruncated ? { bufferTruncated: true } : {}),
              stdout: truncateText(error.stdout ?? "", config.state.maxCommandOutputChars),
              stderr: truncateText(fallbackStderr, config.state.maxCommandOutputChars),
            };
          } else {
            throw error;
          }
        }
        return okResult(JSON.stringify(result), result);
      },
    },
    {
      name: "take_screenshot",
      title: "Take screenshot",
      description: "Capture screen as PNG.",
      inputSchema: {
        type: "object",
        properties: { control_pin: { type: "string" } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Taking screenshot", "Screenshot ready", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_SCREENSHOT", config.state.allowScreenshot, args.control_pin, authContext);
        await mkdir(config.state.artifactDir, { recursive: true });
        const outFile = path.join(config.state.artifactDir, `screenshot-${Date.now()}.png`);
        try {
          if (config.state.platform === "darwin") {
            await execFileAsync("screencapture", ["-x", outFile], { timeout: 15000 });
          } else if (config.state.platform === "win32") {
            const capRes = await runPowerShell(
              `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bitmap = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$bitmap.Save($env:LOCAL_MCP_SCREENSHOT_PATH, [System.Drawing.Imaging.ImageFormat]::Png)
$graphics.Dispose()
$bitmap.Dispose()
`,
              { config, timeoutMs: 15000, sta: true, env: { LOCAL_MCP_SCREENSHOT_PATH: outFile } }
            );
            if (capRes.exitCode !== 0) {
              throw new Error(capRes.stderr.text || "Screenshot PowerShell script failed.");
            }
          } else {
            throw new Error(`Screenshot capture is not supported on ${config.state.platform}.`);
          }
          const bytes = await readFile(outFile);
          return {
            content: [
              { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
              { type: "text", text: `Captured screenshot (${bytes.length} bytes).` },
            ],
            structuredContent: { mimeType: "image/png", bytes: bytes.length },
          };
        } finally {
          await rm(outFile, { force: true }).catch(() => {});
        }
      },
    },
    {
      name: "open_target",
      title: "Open target",
      description: "Open a URL, local path, or app.",
      inputSchema: {
        type: "object",
        properties: {
          target: { type: "string", minLength: 1 },
          control_pin: { type: "string" },
        },
        required: ["target"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Opening local target", "Local target opened", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_OPEN", config.state.allowOpen, args.control_pin, authContext);
        const rawTarget = String(args.target || "").trim();
        if (!rawTarget) throw new Error("target is required.");
        const isUrl = /^https?:\/\//i.test(rawTarget);
        const resolvedTarget = isUrl
          ? rawTarget
          : rawTarget.includes("/") || rawTarget.includes("\\") || rawTarget.startsWith(".") || rawTarget.startsWith("~")
          ? await config.resolveAllowedPath(rawTarget, { mustExist: true })
          : rawTarget;

        if (config.state.platform === "darwin") {
          await execFileAsync("open", [resolvedTarget], { timeout: 10000 });
        } else if (config.state.platform === "win32") {
          const openRes = await runPowerShell("$ErrorActionPreference = 'Stop'; Start-Process -FilePath $env:LOCAL_MCP_OPEN_TARGET", {
            config,
            timeoutMs: 10000,
            env: { LOCAL_MCP_OPEN_TARGET: resolvedTarget },
          });
          if (openRes.exitCode !== 0) {
            throw new Error(openRes.stderr.text || "Failed to open target.");
          }
        } else {
          await execFileAsync("xdg-open", [resolvedTarget], { timeout: 10000 });
        }
        const payload = { ok: true, target: resolvedTarget };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "run_applescript",
      title: "Run AppleScript",
      description: "Run AppleScript on macOS.",
      inputSchema: {
        type: "object",
        properties: {
          script: { type: "string", minLength: 1 },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 60000 },
          control_pin: { type: "string" },
        },
        required: ["script"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running AppleScript", "AppleScript finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_APPLESCRIPT", config.state.allowAppleScript, args.control_pin, authContext);
        if (config.state.platform !== "darwin") {
          throw new Error("AppleScript automation is only supported on macOS.");
        }
        const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? config.state.commandTimeoutMs) || 15000, 1000), 60000);
        const lineArgs = String(args.script || "").split("\n").flatMap((line) => ["-e", line]);
        const out = await execFileAsync("osascript", lineArgs, {
          timeout: timeoutMs,
          maxBuffer: Math.max(config.state.maxCommandOutputChars * 4, 1024 * 1024),
        });
        const payload = {
          exitCode: 0,
          stdout: truncateText(out.stdout ?? "", config.state.maxCommandOutputChars),
          stderr: truncateText(out.stderr ?? "", config.state.maxCommandOutputChars),
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "run_powershell",
      title: "Run PowerShell",
      description: "Run UTF-8 PowerShell (.ps1) on Windows.",
      inputSchema: {
        type: "object",
        properties: {
          script: { type: "string", minLength: 1 },
          cwd: { type: "string" },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
          control_pin: { type: "string" },
        },
        required: ["script"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running PowerShell", "PowerShell finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability(
          "ALLOW_SHELL + ALLOW_UNSAFE_SHELL",
          config.state.allowShell && config.state.allowUnsafeShell,
          args.control_pin,
          authContext
        );
        const workDir = args.cwd
          ? await config.resolveAllowedPath(args.cwd, { mustExist: true })
          : await config.resolveAllowedPath(config.state.allowedRoots[0] || ".", { mustExist: true });
        const payload = await runPowerShell(String(args.script || ""), {
          config,
          cwd: workDir,
          timeoutMs: args.timeoutMs,
        });
        return okResult(JSON.stringify(payload), payload);
      },
    },
  ];
}
