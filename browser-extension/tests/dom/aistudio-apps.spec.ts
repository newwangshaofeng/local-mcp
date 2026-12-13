import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, Browser, Page } from "playwright-core";
import { existsSync, readdirSync } from "node:fs";

function resolveChromiumExecutable(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  }
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const cacheDir = path.join(localAppData, "ms-playwright");
    if (existsSync(cacheDir)) {
      const dirs = readdirSync(cacheDir)
        .filter((d) => /^chromium(?:_headless_shell)?-\d+$/.test(d))
        .sort()
        .reverse();
      for (const d of dirs) {
        const candidates = [
          path.join(cacheDir, d, "chrome-win64", "chrome.exe"),
          path.join(cacheDir, d, "chrome-win", "chrome.exe"),
          path.join(cacheDir, d, "chrome-headless-shell-win64", "chrome-headless-shell.exe"),
        ];
        for (const c of candidates) {
          if (existsSync(c)) return c;
        }
      }
    }
  }
  return undefined;
}

const CONTENT_BUNDLE_PATH = path.resolve(import.meta.dirname, "../../dist/content.js");

const FIXTURE_HTML = `<!doctype html>
<html>
  <body>
    <a id="sidebar-app-link" href="/apps/other-app">Other App</a>
    <div class="workspace">
      <ms-code-assistant-chat>
        <div id="messages">
          <div class="bubble model">
            <pre id="historical-pre">jsonlCopy code{"type": "function_call_start", "name": "read_file", "call_id": 99}
{"type": "parameter", "key": "path", "value": "old.txt"}
{"type": "function_call_end", "call_id": 99}</pre>
          </div>
        </div>
        <div class="input-container">
          <textarea id="chat-input" placeholder="Ask AI Studio..."></textarea>
          <button id="send-btn" class="send-button" aria-label="Send" type="button">Send</button>
          <button id="stop-btn" class="stop-button" aria-label="Stop" type="button" style="display:none">Stop</button>
        </div>
      </ms-code-assistant-chat>
      <div class="monaco-editor">
        <textarea id="monaco-input" class="inputarea"></textarea>
      </div>
    </div>
  </body>
</html>`;

describe("AI Studio Build DOM integration (Playwright)", () => {
  let browser: Browser;

  beforeAll(async () => {
    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
  }, 30000);

  afterAll(async () => {
    await browser?.close();
  }, 30000);

  async function mountFixture(): Promise<Page> {
    const page = await browser.newPage();
    await page.route("https://aistudio.google.com/**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: FIXTURE_HTML,
      });
    });

    await page.goto("https://aistudio.google.com/apps/app-1");
    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__LOCALMCP_BRIDGE_DISABLE_AUTO__ = true;
    });

    const bundle = readFileSync(CONTENT_BUNDLE_PATH, "utf8");
    await page.addScriptTag({ content: bundle });

    await page.evaluate(() => {
      const submittedValues: string[] = [];
      const callsSent: Array<{ reqId: string; callId: string; toolName: string; args: Record<string, unknown> }> = [];
      const listeners: Array<(msg: unknown) => void> = [];
      const sendBtn = document.getElementById("send-btn") as HTMLButtonElement;
      const chatInput = document.getElementById("chat-input") as HTMLTextAreaElement;

      sendBtn.addEventListener("click", () => {
        submittedValues.push(chatInput.value);
        chatInput.value = "";
      });
      chatInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          submittedValues.push(chatInput.value);
          chatInput.value = "";
        }
      });

      const emit = (msg: unknown) => {
        for (const fn of listeners) fn(msg);
      };

      const transport = {
        send(msg: Record<string, unknown>) {
          if (msg.type === "GET_STATE") {
            emit({
              type: "STATE_SNAPSHOT",
              reqId: msg.reqId,
              connected: true,
              serverInfo: { name: "LocalMCP-Test", version: "0.2.7" },
              endpoint: "http://127.0.0.1:8787/mcp",
              instructions: "Test GUIDE rule",
              config: {
                endpoint: "http://127.0.0.1:8787/mcp",
                secretKey: "",
                promptMode: "compact",
                autoExecutePolicy: "readonly",
                autoSubmit: true,
                toolTimeoutMs: 30000,
                disabledTools: [],
              },
              tools: [
                {
                  name: "read_file",
                  description: "Read file",
                  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
                  annotations: { readOnlyHint: true },
                },
                {
                  name: "write_file",
                  description: "Write file",
                  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
                  annotations: { readOnlyHint: false, destructiveHint: true },
                },
              ],
            });
          } else if (msg.type === "CALL_TOOL") {
            callsSent.push({
              reqId: String(msg.reqId),
              callId: String(msg.callId),
              toolName: String(msg.toolName),
              args: (msg.args as Record<string, unknown>) || {},
            });
          }
        },
        onMessage(fn: (msg: unknown) => void) {
          listeners.push(fn);
          return () => {
            const i = listeners.indexOf(fn);
            if (i >= 0) listeners.splice(i, 1);
          };
        },
      };

      const bridge = (
        window as unknown as {
          LocalMcpAiStudioBridge: { bootstrapAiStudioBridge: (t: unknown) => unknown };
        }
      ).LocalMcpAiStudioBridge.bootstrapAiStudioBridge(transport);

      (window as unknown as Record<string, unknown>).__TEST_CTX__ = {
        bridge,
        submittedValues,
        callsSent,
        emit,
      };
    });

    return page;
  }

  it("never writes to .monaco-editor, flushes chips on Ctrl+Enter, freezes historical blocks, and enforces readonly vs write approval", async () => {
    const page = await mountFixture();
    try {
      // 1. Historical pre block must stay historical and NEVER auto-execute
      await page.waitForSelector('.localmcp-card[data-call-id="99"]');
      const histState = await page.getAttribute('.localmcp-card[data-call-id="99"]', "data-state");
      expect(histState).toBe("historical");
      const callsBeforeSubmit = await page.evaluate(
        () => (window as unknown as { __TEST_CTX__: { callsSent: unknown[] } }).__TEST_CTX__.callsSent.length
      );
      expect(callsBeforeSubmit).toBe(0);

      // 2. Click Inject Tools -> chip mounts above input, Monaco stays untouched
      await page.click('[data-localmcp-ui="control-bar"] button[data-action="inject-tools"]');
      await page.waitForSelector(".localmcp-chip");
      await page.fill("#chat-input", "Please inspect README.md");

      // Ctrl+Enter flushes chip into #chat-input before submission and arms TurnGate
      await page.focus("#chat-input");
      await page.keyboard.press("Control+Enter");

      const { submittedValues, monacoVal } = await page.evaluate(() => ({
        submittedValues: (window as unknown as { __TEST_CTX__: { submittedValues: string[] } }).__TEST_CTX__.submittedValues,
        monacoVal: (document.getElementById("monaco-input") as HTMLTextAreaElement).value,
      }));
      expect(monacoVal).toBe("");
      expect(submittedValues.length).toBe(1);
      expect(submittedValues[0]).toContain("[LocalMCP Tools");
      expect(submittedValues[0]).toContain("Please inspect README.md");

      // 3. Model renders a read_file call (auto-exec) and a write_file call (pending approval)
      await page.evaluate(() => {
        const stopBtn = document.getElementById("stop-btn") as HTMLButtonElement;
        stopBtn.style.display = "inline-block";

        const msgs = document.getElementById("messages")!;
        const modelBubble = document.createElement("div");
        modelBubble.className = "bubble model";
        modelBubble.innerHTML = `<pre id="live-pre">{"type": "function_call_start", "name": "read_file", "call_id": 1}
{"type": "parameter", "key": "path", "value": "README.md"}
{"type": "function_call_end", "call_id": 1}
{"type": "function_call_start", "name": "write_file", "call_id": 2}
{"type": "parameter", "key": "path", "value": "out.txt"}
{"type": "function_call_end", "call_id": 2}</pre>`;
        msgs.appendChild(modelBubble);
      });

      // Wait for read_file to auto-execute while write_file stays pending_approval
      await page.waitForFunction(
        () => (window as unknown as { __TEST_CTX__: { callsSent: unknown[] } }).__TEST_CTX__.callsSent.length === 1
      );
      const writeState = await page.getAttribute('.localmcp-card[data-call-id="2"]', "data-state");
      expect(writeState).toBe("pending_approval");

      // 4. Return read_file result while Stop button is visible -> must NOT auto-submit yet
      await page.evaluate(() => {
        const ctx = (
          window as unknown as {
            __TEST_CTX__: {
              callsSent: Array<{ reqId: string; callId: string }>;
              emit: (m: unknown) => void;
            };
          }
        ).__TEST_CTX__;
        const first = ctx.callsSent[0];
        ctx.emit({
          type: "TOOL_RESULT",
          reqId: first.reqId,
          callId: first.callId,
          ok: true,
          isError: false,
          text: "# README content",
          durationMs: 12,
        });
      });

      await page.waitForTimeout(350);
      const countWhileStopped = await page.evaluate(
        () => (window as unknown as { __TEST_CTX__: { submittedValues: string[] } }).__TEST_CTX__.submittedValues.length
      );
      expect(countWhileStopped).toBe(1);

      // Hide Stop button -> waitForIdle resolves and auto-submits <function_result>
      await page.evaluate(() => {
        const stopBtn = document.getElementById("stop-btn") as HTMLButtonElement;
        stopBtn.style.display = "none";
      });

      await page.waitForFunction(
        () => (window as unknown as { __TEST_CTX__: { submittedValues: string[] } }).__TEST_CTX__.submittedValues.length === 2
      );
      const secondSubmit = await page.evaluate(
        () => (window as unknown as { __TEST_CTX__: { submittedValues: string[] } }).__TEST_CTX__.submittedValues[1]
      );
      expect(secondSubmit).toContain('<function_result call_id="1" tool="read_file" status="ok">');
      expect(secondSubmit).toContain("# README content");
    } finally {
      await page.close();
    }
  }, 30000);

  it("drops late TOOL_RESULT auto-insertion when user switches to another App mid-flight", async () => {
    const page = await mountFixture();
    try {
      await page.fill("#chat-input", "Start turn");
      await page.click("#send-btn");

      await page.evaluate(() => {
        const msgs = document.getElementById("messages")!;
        const modelBubble = document.createElement("div");
        modelBubble.className = "bubble model";
        modelBubble.innerHTML = `<pre id="inflight-pre">{"type": "function_call_start", "name": "read_file", "call_id": 7}
{"type": "parameter", "key": "path", "value": "slow.txt"}
{"type": "function_call_end", "call_id": 7}</pre>`;
        msgs.appendChild(modelBubble);
      });

      await page.waitForFunction(
        () => (window as unknown as { __TEST_CTX__: { callsSent: unknown[] } }).__TEST_CTX__.callsSent.length === 1
      );

      // Navigate to a different app via SPA pushState while tool call is in flight
      await page.evaluate(() => {
        history.pushState({}, "", "/apps/app-2");
      });
      await page.waitForTimeout(450);

      // Now deliver the late TOOL_RESULT
      await page.evaluate(() => {
        const ctx = (
          window as unknown as {
            __TEST_CTX__: {
              callsSent: Array<{ reqId: string; callId: string }>;
              emit: (m: unknown) => void;
            };
          }
        ).__TEST_CTX__;
        const call = ctx.callsSent[0];
        ctx.emit({
          type: "TOOL_RESULT",
          reqId: call.reqId,
          callId: call.callId,
          ok: true,
          isError: false,
          text: "stale result from app-1",
          durationMs: 500,
        });
      });

      await page.waitForTimeout(400);
      const { submittedCount, inputVal, chipCount } = await page.evaluate(() => ({
        submittedCount: (window as unknown as { __TEST_CTX__: { submittedValues: string[] } }).__TEST_CTX__.submittedValues.length,
        inputVal: (document.getElementById("chat-input") as HTMLTextAreaElement).value,
        chipCount: document.querySelectorAll(".localmcp-chip").length,
      }));
      expect(submittedCount).toBe(1);
      expect(inputVal).toBe("");
      expect(chipCount).toBe(0);
    } finally {
      await page.close();
    }
  }, 30000);
});
