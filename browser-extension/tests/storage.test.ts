import { describe, expect, it } from "vitest";
import {
  normalizeBridgeConfig,
  parseEndpointAndSecret,
  parsePairingJson,
  requiresOptionalHostPermission,
} from "../src/shared/storage.js";

describe("storage URL & secret-key parsing", () => {
  it("extracts secret-key from public LocalMCP tunnel URL and cleans endpoint", () => {
    const parsed = parseEndpointAndSecret(
      "https://mcp-i7-3tme.xmin.top/mcp?secret-key=33d41e2e-2172-464b-b711-622314af4508"
    );
    expect(parsed.endpoint).toBe("https://mcp-i7-3tme.xmin.top/mcp");
    expect(parsed.secretKey).toBe("33d41e2e-2172-464b-b711-622314af4508");
    expect(parsed.extractedSecretFromUrl).toBe(true);
  });

  it("defaults bare origin path to /mcp and supports token/secret_key query aliases", () => {
    const parsed = parseEndpointAndSecret("https://mcp.example.com?token=abc-123");
    expect(parsed.endpoint).toBe("https://mcp.example.com/mcp");
    expect(parsed.secretKey).toBe("abc-123");
    expect(parsed.extractedSecretFromUrl).toBe(true);
  });

  it("normalizes BridgeConfig containing a full ?secret-key= URL", () => {
    const cfg = normalizeBridgeConfig({
      endpoint: "https://mcp-i7-3tme.xmin.top/mcp?secret-key=my-key-999",
      secretKey: "",
    });
    expect(cfg.endpoint).toBe("https://mcp-i7-3tme.xmin.top/mcp");
    expect(cfg.secretKey).toBe("my-key-999");
  });

  it("parses both raw public URLs and JSON payloads in parsePairingJson", () => {
    const fromUrl = parsePairingJson(
      "https://mcp-i7-3tme.xmin.top/mcp?secret-key=33d41e2e-2172-464b-b711-622314af4508"
    );
    expect(fromUrl).toEqual({
      endpoint: "https://mcp-i7-3tme.xmin.top/mcp",
      secretKey: "33d41e2e-2172-464b-b711-622314af4508",
    });

    const fromJson = parsePairingJson(
      '{"url":"https://mcp.example.com/mcp?secret-key=from-url"}'
    );
    expect(fromJson).toEqual({
      endpoint: "https://mcp.example.com/mcp",
      secretKey: "from-url",
    });
  });

  it("requires optional host permission only for non-loopback plain http endpoints", () => {
    expect(requiresOptionalHostPermission("https://mcp-i7-3tme.xmin.top/mcp")).toBe(false);
    expect(requiresOptionalHostPermission("http://127.0.0.1:8787/mcp")).toBe(false);
    expect(requiresOptionalHostPermission("http://localhost:8787/mcp")).toBe(false);
    expect(requiresOptionalHostPermission("http://192.168.1.50:8787/mcp")).toBe(true);
  });
});
