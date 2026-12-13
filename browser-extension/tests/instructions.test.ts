import { describe, expect, it } from "vitest";
import { buildSystemInstructions, executeLocalGetToolSchema } from "../src/shared/instructions.js";
import { McpToolSummary } from "../src/shared/types.js";

const SAMPLE_TOOLS: McpToolSummary[] = [
  {
    name: "read_file",
    description: "Read file contents by lines or bytes.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer" },
        endLine: { type: "integer" },
      },
      required: ["path"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "write_file",
    description: "Write or overwrite a file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

describe("instructions builder & local get_tool_schema", () => {
  it("builds compact prompt filtering disabled tools and appending LocalMCP workspace instructions", () => {
    const prompt = buildSystemInstructions(
      SAMPLE_TOOLS,
      "Follow GUIDE.md rule #1: always verify paths.",
      { promptMode: "compact", disabledTools: ["write_file"] }
    );

    expect(prompt).toContain("read_file (path, startLine?, endLine?)");
    expect(prompt).not.toContain("write_file");
    expect(prompt).toContain("get_tool_schema (names: string[])");
    expect(prompt).toContain("WORKSPACE INSTRUCTIONS (from LocalMCP):");
    expect(prompt).toContain("Follow GUIDE.md rule #1: always verify paths.");
  });

  it("includes full inline schemas in full prompt mode", () => {
    const prompt = buildSystemInstructions(SAMPLE_TOOLS, "", {
      promptMode: "full",
      disabledTools: [],
    });
    expect(prompt).toContain('"required":["path","content"]');
  });

  it("executes local get_tool_schema returning requested schemas and flagging unknown/disabled tools", () => {
    const res = executeLocalGetToolSchema(
      { names: ["read_file", "write_file", "non_existent"] },
      SAMPLE_TOOLS,
      ["write_file"]
    );
    expect(res.ok).toBe(true);
    expect(res.isError).toBe(false);
    const parsed = JSON.parse(res.text);
    expect(parsed.schemas.read_file.inputSchema.required).toEqual(["path"]);
    expect(parsed.disabled).toEqual(["write_file"]);
    expect(parsed.unknown).toEqual(["non_existent"]);
  });

  it("returns error when only unknown tools are requested", () => {
    const res = executeLocalGetToolSchema({ names: ["ghost_tool"] }, SAMPLE_TOOLS, []);
    expect(res.ok).toBe(false);
    expect(res.isError).toBe(true);
  });
});
