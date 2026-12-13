import { describe, expect, it } from "vitest";
import {
  formatFunctionResult,
  isFunctionResultText,
  parseJsonlToolCalls,
} from "../src/shared/protocol-jsonl.js";

describe("protocol-jsonl parser", () => {
  it("parses a complete single tool call with nested args, Chinese text, and newlines", () => {
    const raw = [
      "```jsonl",
      '{"type": "function_call_start", "name": "write_file", "call_id": 1}',
      '{"type": "description", "text": "写入中文配置"}',
      '{"type": "parameter", "key": "path", "value": "D:\\\\workspace\\\\demo.json"}',
      '{"type": "parameter", "key": "payload", "value": {"title": "你好", "lines": ["第一行\\n第二行", 2], "ok": true}}',
      '{"type": "function_call_end", "call_id": 1}',
      "```",
    ].join("\n");

    const parsed = parseJsonlToolCalls(raw);
    expect(parsed.hasProtocolLines).toBe(true);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].callId).toBe("1");
    expect(parsed.calls[0].toolName).toBe("write_file");
    expect(parsed.calls[0].description).toBe("写入中文配置");
    expect(parsed.calls[0].status).toBe("complete");
    expect(parsed.calls[0].args).toEqual({
      path: "D:\\workspace\\demo.json",
      payload: { title: "你好", lines: ["第一行\n第二行", 2], ok: true },
    });
  });

  it("strips AI Studio dirty language/copy prefixes in English and Chinese", () => {
    const rawEn =
      'jsonlCopy code{"type": "function_call_start", "name": "read_file", "call_id": 1}\n' +
      '{"type": "parameter", "key": "path", "value": "README.md"}\n' +
      '{"type": "function_call_end", "call_id": 1}';
    const resEn = parseJsonlToolCalls(rawEn);
    expect(resEn.calls).toHaveLength(1);
    expect(resEn.calls[0].toolName).toBe("read_file");
    expect(resEn.calls[0].status).toBe("complete");

    const rawZh =
      'json复制代码{"type": "function_call_start", "name": "list_directory", "call_id": 2}\n' +
      '{"type": "parameter", "key": "path", "value": "."}\n' +
      '{"type": "function_call_end", "call_id": 2}';
    const resZh = parseJsonlToolCalls(rawZh);
    expect(resZh.calls).toHaveLength(1);
    expect(resZh.calls[0].toolName).toBe("list_directory");
    expect(resZh.calls[0].callId).toBe("2");
    expect(resZh.calls[0].status).toBe("complete");
  });

  it("parses multiple independent calls in a single pre block with distinct signatures", () => {
    const raw = [
      '{"type": "function_call_start", "name": "read_file", "call_id": 1}',
      '{"type": "parameter", "key": "path", "value": "a.ts"}',
      '{"type": "function_call_end", "call_id": 1}',
      '{"type": "function_call_start", "name": "read_file", "call_id": 2}',
      '{"type": "parameter", "key": "path", "value": "b.ts"}',
      '{"type": "function_call_end", "call_id": 2}',
    ].join("\n");

    const parsed = parseJsonlToolCalls(raw);
    expect(parsed.calls).toHaveLength(2);
    expect(parsed.calls[0].callId).toBe("1");
    expect(parsed.calls[1].callId).toBe("2");
    expect(parsed.calls[0].signature).not.toBe(parsed.calls[1].signature);
  });

  it("handles streaming unfinished calls and tolerates invalid JSON lines", () => {
    const raw = [
      '{"type": "function_call_start", "name": "search_files", "call_id": 3}',
      '{"type": "parameter", "key": "query", "value": "broken',
      '{"type": "parameter", "key": "path", "value": "src"}',
    ].join("\n");

    const parsed = parseJsonlToolCalls(raw);
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].status).toBe("streaming");
    expect(parsed.calls[0].args).toEqual({ path: "src" });
    expect(parsed.warnings.length).toBeGreaterThan(0);
  });

  it("formats and detects <function_result> blocks", () => {
    const formatted = formatFunctionResult({
      callId: "1",
      toolName: "read_file",
      ok: true,
      text: "hello world",
    });
    expect(formatted).toBe('<function_result call_id="1" tool="read_file" status="ok">\nhello world\n</function_result>');
    expect(isFunctionResultText(formatted)).toBe(true);
    expect(isFunctionResultText("plain message")).toBe(false);
  });
});
