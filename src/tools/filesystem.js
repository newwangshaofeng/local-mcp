import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  access,
  appendFile,
  cp,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CONTROL_SECURITY_SCHEMES, okResult, toolMeta } from "../core/protocol.js";
import { fastSearchCandidateFiles } from "../core/fast-search.js";
import {
  extractStatMetadata,
  formatSearchMatchMeta,
  matchesExtensions,
  matchesFileType,
  matchesTimeFilters,
  normalizeSearchOptions,
  sortSearchEntries,
} from "../core/search-filters.js";
import { applyPatchOperations } from "./apply-patch.js";

const MAX_LINE_READ_FILE_BYTES = 16 * 1024 * 1024;
const MAX_STAT_HASH_BYTES = 50 * 1024 * 1024;
const MAX_TRANSFER_CHUNK_BYTES = 1048576;
const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SORT_CANDIDATES = 20000;
const DEFAULT_SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "__pycache__"]);

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function detectEol(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function normalizeToEol(text, eol) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\n/g, eol);
}

function findAllOccurrences(haystack, needle) {
  if (!needle) return [];
  const positions = [];
  let from = 0;
  while (from <= haystack.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    positions.push(idx);
    from = idx + needle.length;
  }
  return positions;
}

function offsetToLineNumber(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function buildCompactDiff(beforeText, afterText, displayPath, maxChars = 4000) {
  const beforeLines = beforeText.replace(/\r\n/g, "\n").split("\n");
  const afterLines = afterText.replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  while (start < beforeLines.length && start < afterLines.length && beforeLines[start] === afterLines[start]) {
    start += 1;
  }
  let endBefore = beforeLines.length - 1;
  let endAfter = afterLines.length - 1;
  while (endBefore >= start && endAfter >= start && beforeLines[endBefore] === afterLines[endAfter]) {
    endBefore -= 1;
    endAfter -= 1;
  }
  if (start > endBefore && start > endAfter) return "";

  const ctxStart = Math.max(0, start - 2);
  const ctxEndBefore = Math.min(beforeLines.length - 1, endBefore + 2);
  const ctxEndAfter = Math.min(afterLines.length - 1, endAfter + 2);
  const header = `--- ${displayPath}\n+++ ${displayPath}\n@@ -${ctxStart + 1},${ctxEndBefore - ctxStart + 1} +${ctxStart + 1},${ctxEndAfter - ctxStart + 1} @@`;
  const body = [];
  for (let i = ctxStart; i < start; i += 1) body.push(` ${beforeLines[i]}`);
  for (let i = start; i <= endBefore; i += 1) body.push(`-${beforeLines[i]}`);
  for (let i = start; i <= endAfter; i += 1) body.push(`+${afterLines[i]}`);
  for (let i = endAfter + 1; i <= ctxEndAfter; i += 1) body.push(` ${afterLines[i]}`);
  const full = `${header}\n${body.join("\n")}`;
  return full.length <= maxChars ? full : `${full.slice(0, maxChars)}\n... [diff truncated]`;
}

function globToRegExp(pattern) {
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex, "i");
}

function matchesFilePattern(relPath, fileName, rawPattern) {
  if (!rawPattern) return true;
  const pattern = rawPattern.replaceAll("\\", "/").trim();
  if (!pattern) return true;
  if (!/[*?]/.test(pattern)) {
    const lower = pattern.toLowerCase();
    return relPath.toLowerCase().includes(lower) || fileName.toLowerCase().includes(lower);
  }
  const re = globToRegExp(pattern);
  return pattern.includes("/") ? re.test(relPath) : re.test(fileName) || re.test(relPath);
}

function sliceUtf8ToBytes(str, maxBytes) {
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

async function walkDirectory(dirPath, { maxDepth, includeHidden, maxEntries, offset = 0, assertPublicPath }) {
  const entries = [];
  const unreadableDirs = [];
  let seenCount = 0;
  let truncated = false;

  async function visit(currentDir, depth) {
    if (truncated) return;
    let dirents;
    try {
      dirents = await readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      if (depth === 1) throw err;
      const relDir = path.relative(dirPath, currentDir).replaceAll("\\", "/");
      unreadableDirs.push({ path: relDir, error: err?.code || err?.message || "read_error" });
      return;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (!includeHidden && dirent.name.startsWith(".")) continue;
      const fullPath = path.join(currentDir, dirent.name);
      try { assertPublicPath(fullPath); } catch { continue; }
      if (seenCount >= offset + maxEntries) {
        truncated = true;
        return;
      }
      const relPath = path.relative(dirPath, fullPath).replaceAll("\\", "/");
      const type = dirent.isDirectory() ? "directory" : dirent.isSymbolicLink() ? "symlink" : "file";
      if (seenCount >= offset) {
        entries.push({ name: dirent.name, path: relPath, type });
      }
      seenCount += 1;
      if (dirent.isDirectory() && depth < maxDepth && !truncated) {
        await visit(fullPath, depth + 1);
      }
    }
  }

  await visit(dirPath, 1);
  return { entries, truncated, unreadableDirs };
}

function withCode(error, code) {
  if (error && typeof error === "object" && !error.code) error.code = code;
  return error;
}

function toWriteBuffer(content, encoding) {
  const rawContent = String(content ?? "");
  return encoding === "base64"
    ? Buffer.from(rawContent.replace(/\s+/g, ""), "base64")
    : Buffer.from(rawContent, "utf8");
}

const EDIT_ITEM_SCHEMA = {
  type: "object",
  properties: {
    old_string: { type: "string", minLength: 1 },
    new_string: { type: "string" },
    replace_all: { type: "boolean" },
    expected_replacements: { type: "integer", minimum: 1 },
  },
  required: ["old_string", "new_string"],
  additionalProperties: false,
};

async function listDirectoryCore(config, args) {
  const dirPath = await config.resolveAllowedPath(args.path || ".", { mustExist: true, accessMode: "read" });
  const depth = Math.min(Math.max(Number(args.depth ?? 1) || 1, 1), 3);
  const includeHidden = Boolean(args.includeHidden);
  const offset = Math.max(0, Math.trunc(Number(args.offset ?? 0) || 0));
  const maxEntries = Math.min(
    Math.max(Math.trunc(Number(args.limit ?? config.state.maxDirectoryEntries) || config.state.maxDirectoryEntries), 1),
    2000
  );
  const { entries, truncated, unreadableDirs } = await walkDirectory(dirPath, {
    maxDepth: depth,
    includeHidden,
    offset,
    assertPublicPath: config.assertPublicPath,
    maxEntries,
  });
  const payload = {
    root: dirPath,
    offset,
    limit: maxEntries,
    count: entries.length,
    truncated,
    hasMore: truncated,
    nextOffset: truncated ? offset + entries.length : null,
    entries,
    ...(unreadableDirs.length > 0
      ? { unreadableDirs, warnings: [`Skipped ${unreadableDirs.length} unreadable subdirectory(s).`] }
      : {}),
  };
  return payload;
}

async function readFileCore(config, args, { byteCap = Infinity } = {}) {
  if (!args.path || typeof args.path !== "string") {
    throw new Error("path is required.");
  }
  const filePath = await config.resolveAllowedPath(args.path, { mustExist: true, accessMode: "read" });
  const encoding = args.encoding === "base64" ? "base64" : "utf8";
  const baseByteLimit = Math.min(
    Math.max(Number(args.maxBytes ?? config.state.maxReadBytes) || config.state.maxReadBytes, 1),
    config.state.maxReadBytes,
    1048576
  );
  const byteLimit = Math.max(1, Math.min(baseByteLimit, Number.isFinite(byteCap) ? Math.floor(byteCap) : baseByteLimit));

  const info = await stat(filePath);
  if (!info.isFile()) {
    throw withCode(new Error(`Target "${filePath}" is not a regular file.`), "NOT_A_FILE");
  }

  const explicitLineArgs =
    args.startLine !== undefined ||
    args.endLine !== undefined ||
    args.maxLines !== undefined ||
    args.limit !== undefined ||
    args.withLineNumbers !== undefined;

  const dshLineOffset = encoding === "utf8" && args.byteOffset === undefined && args.offset !== undefined;
  const lineMode = encoding === "utf8" && args.byteOffset === undefined && (explicitLineArgs || dshLineOffset);

  if (lineMode) {
    if (info.size > MAX_LINE_READ_FILE_BYTES) {
      throw withCode(
        new Error(
          `File size (${info.size} bytes) exceeds line-range read limit (${MAX_LINE_READ_FILE_BYTES} bytes). Use byteOffset or transfer_file read_chunk instead.`
        ),
        "FILE_TOO_LARGE"
      );
    }
    const raw = await readFile(filePath, "utf8");
    const normalized = raw.replace(/\r\n/g, "\n");
    const allLines = normalized === "" ? [] : normalized.split("\n");
    if (allLines.length > 0 && normalized.endsWith("\n")) allLines.pop();
    const totalLines = allLines.length;

    const startLine = Math.max(1, Number(args.startLine ?? args.offset ?? 1) || 1);
    if (totalLines === 0 || startLine > totalLines) {
      const payload = {
        path: filePath,
        encoding: "utf8",
        size: info.size,
        totalLines,
        startLine: 0,
        endLine: 0,
        linesRead: 0,
        bytesRead: 0,
        nextLine: null,
        eof: true,
        truncated: false,
        content: "",
      };
      return { payload, byteLimited: false };
    }

    const requestedMaxLines = args.limit ?? args.maxLines;
    const defaultLineCount = requestedMaxLines !== undefined ? Number(requestedMaxLines) : 600;
    const defaultEnd =
      args.endLine !== undefined
        ? Number(args.endLine)
        : startLine + defaultLineCount - 1;
    const maxLineCap = Math.min(2000, Math.max(1, requestedMaxLines !== undefined ? Number(requestedMaxLines) : 2000));
    const requestedEnd = Math.min(totalLines, Math.max(startLine - 1, defaultEnd));
    const cappedEnd = Math.min(requestedEnd, startLine + maxLineCap - 1);

    // Default to numbered lines when using DSH/Codex offset/limit pagination unless explicitly disabled.
    const useLineNumbers =
      args.withLineNumbers !== undefined
        ? Boolean(args.withLineNumbers)
        : args.offset !== undefined || args.limit !== undefined;

    const selected = [];
    let byteCount = 0;
    let truncatedByBytes = false;
    let lineTruncated = false;
    let actualEnd = startLine - 1;

    for (let lineNum = startLine; lineNum <= cappedEnd; lineNum += 1) {
      const lineText = allLines[lineNum - 1] ?? "";
      const formatted = useLineNumbers ? `${lineNum}: ${lineText}` : lineText;
      const additionBytes = Buffer.byteLength(selected.length > 0 ? `\n${formatted}` : formatted, "utf8");
      if (byteCount + additionBytes > byteLimit) {
        if (selected.length > 0) {
          truncatedByBytes = true;
          break;
        }
        selected.push(sliceUtf8ToBytes(formatted, byteLimit));
        truncatedByBytes = true;
        lineTruncated = true;
        actualEnd = lineNum;
        break;
      }
      selected.push(formatted);
      byteCount += additionBytes;
      actualEnd = lineNum;
    }

    const content = selected.join("\n");
    const eof = !lineTruncated && actualEnd >= totalLines;
    const truncated = truncatedByBytes || actualEnd < totalLines;
    const payload = {
      path: filePath,
      encoding: "utf8",
      size: info.size,
      totalLines,
      startLine,
      endLine: Math.max(0, actualEnd),
      linesRead: selected.length,
      bytesRead: Buffer.byteLength(content, "utf8"),
      nextLine: eof ? null : (lineTruncated ? actualEnd : actualEnd + 1),
      eof,
      truncated,
      ...(lineTruncated ? { lineTruncated: true } : {}),
      content,
    };
    return { payload, byteLimited: truncatedByBytes && byteLimit < baseByteLimit };
  }

  const byteOffset = Math.max(0, Number(args.byteOffset ?? args.offset ?? 0) || 0);
  if (byteOffset >= info.size) {
    const payload = {
      path: filePath,
      encoding,
      size: info.size,
      byteOffset,
      bytesRead: 0,
      nextOffset: info.size,
      eof: true,
      truncated: false,
      content: "",
    };
    return { payload, byteLimited: false };
  }

  const readSize = Math.min(info.size - byteOffset, byteLimit);
  const handle = await open(filePath, "r");
  let buf;
  try {
    buf = Buffer.alloc(readSize);
    const { bytesRead } = await handle.read(buf, 0, readSize, byteOffset);
    buf = buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  const content = buf.toString(encoding);
  const nextOffset = byteOffset + buf.length;
  const eof = nextOffset >= info.size;
  const payload = {
    path: filePath,
    encoding,
    size: info.size,
    byteOffset,
    bytesRead: buf.length,
    nextOffset,
    eof,
    truncated: !eof,
    content,
  };
  return { payload, byteLimited: !eof && byteLimit < baseByteLimit && buf.length >= byteLimit };
}

async function writeFileCore(config, args) {
  if (!args.path || typeof args.path !== "string") {
    throw new Error("path is required.");
  }
  const mode = args.mode || "overwrite";
  const encoding = args.encoding === "base64" ? "base64" : "utf8";
  const filePath = await config.resolveAllowedPath(args.path, { mustExist: false });
  await mkdir(path.dirname(filePath), { recursive: true });

  const buffer = toWriteBuffer(args.content, encoding);

  if (mode === "append") {
    await appendFile(filePath, buffer);
  } else {
    await writeFile(filePath, buffer, { flag: mode === "create" ? "wx" : "w" });
  }

  const info = await stat(filePath);
  const payload = {
    path: filePath,
    mode,
    encoding,
    bytesWritten: buffer.length,
    totalSize: info.size,
    sha256: sha256Buffer(buffer),
  };
  return payload;
}

async function editFileCore(config, args, { dryRun = Boolean(args.dryRun), overlay = null } = {}) {
  let filePath;
  let original;
  if (overlay) {
    const overlayKey = await config.resolveAllowedPath(args.path, { mustExist: false });
    if (overlay.has(overlayKey)) {
      filePath = overlayKey;
      original = overlay.get(overlayKey).toString("utf8");
    }
  }
  if (original === undefined) {
    filePath = await config.resolveAllowedPath(args.path, { mustExist: true });
    const info = await stat(filePath);
    if (!info.isFile()) {
      throw withCode(new Error(`Target "${filePath}" is not a regular file.`), "NOT_A_FILE");
    }
    if (info.size > MAX_LINE_READ_FILE_BYTES) {
      throw withCode(
        new Error(`File size (${info.size} bytes) exceeds edit_file limit (${MAX_LINE_READ_FILE_BYTES} bytes).`),
        "FILE_TOO_LARGE"
      );
    }
    original = await readFile(filePath, "utf8");
  }
  const eol = detectEol(original);
  const totalLinesBefore = original === "" ? 0 : original.replace(/\r\n/g, "\n").split("\n").length;
  let updated = original;
  let totalReplacements = 0;
  let editsApplied = 0;

  if (args.startLine !== undefined) {
    if (args.content === undefined) {
      throw new Error("content is required when using startLine/endLine replacement.");
    }
    const normalized = original.replace(/\r\n/g, "\n");
    const hadTrailingNewline = normalized.endsWith("\n");
    const lines = normalized === "" ? [] : normalized.split("\n");
    if (hadTrailingNewline) lines.pop();

    const startLine = Number(args.startLine);
    const endLine = args.endLine !== undefined ? Number(args.endLine) : startLine;
    if (startLine < 1 || startLine > lines.length + 1) {
      throw new Error(`startLine (${startLine}) is out of range (1..${lines.length + 1}).`);
    }
    if (endLine > lines.length) {
      throw new Error(`endLine (${endLine}) exceeds total lines (${lines.length}).`);
    }

    const replacementRaw = String(args.content).replace(/\r\n/g, "\n");
    const replacementLines = replacementRaw === "" ? [] : replacementRaw.split("\n");
    if (replacementLines.length > 0 && replacementRaw.endsWith("\n")) {
      replacementLines.pop();
    }

    const deleteCount = endLine >= startLine ? endLine - startLine + 1 : 0;
    lines.splice(startLine - 1, deleteCount, ...replacementLines);
    updated = lines.length === 0 ? "" : lines.join(eol) + (hadTrailingNewline ? eol : "");
    totalReplacements = 1;
    editsApplied = 1;
  } else {
    const editList = Array.isArray(args.edits)
      ? args.edits
      : args.old_string !== undefined
        ? [
            {
              old_string: args.old_string,
              new_string: args.new_string ?? "",
              replace_all: Boolean(args.replace_all),
              expected_replacements: args.expected_replacements,
            },
          ]
        : [];

    if (editList.length === 0) {
      throw new Error("Provide old_string/new_string, edits[], or startLine/content.");
    }

    for (let i = 0; i < editList.length; i += 1) {
      const item = editList[i];
      if (!item.old_string) {
        throw new Error(`Edit #${i + 1} has an empty old_string.`);
      }
      const needle = normalizeToEol(item.old_string, eol);
      const replacement = normalizeToEol(item.new_string ?? "", eol);
      const matches = findAllOccurrences(updated, needle);

      if (matches.length === 0) {
        throw withCode(new Error(`Edit #${i + 1}: old_string not found in "${filePath}".`), "EDIT_NOT_FOUND");
      }
      if (item.expected_replacements !== undefined && matches.length !== item.expected_replacements) {
        const linesList = matches.slice(0, 5).map(pos => offsetToLineNumber(updated, pos)).join(", ");
        throw withCode(
          new Error(
            `Edit #${i + 1}: expected ${item.expected_replacements} occurrence(s), found ${matches.length} (lines: ${linesList}).`
          ),
          "EDIT_COUNT_MISMATCH"
        );
      }
      if (!item.replace_all && item.expected_replacements === undefined && matches.length > 1) {
        const linesList = matches.slice(0, 5).map(pos => offsetToLineNumber(updated, pos)).join(", ");
        throw withCode(
          new Error(
            `Edit #${i + 1}: old_string matched ${matches.length} times (lines: ${linesList}). Provide more context or set replace_all: true.`
          ),
          "EDIT_AMBIGUOUS"
        );
      }

      updated = item.replace_all || (item.expected_replacements && item.expected_replacements > 1)
        ? updated.split(needle).join(replacement)
        : updated.replace(needle, () => replacement);
      totalReplacements += matches.length;
      editsApplied += 1;
    }
  }

  if (!dryRun) {
    await writeFile(filePath, updated, "utf8");
  }
  const totalLinesAfter = updated === "" ? 0 : updated.replace(/\r\n/g, "\n").split("\n").length;
  const diff = buildCompactDiff(original, updated, filePath);
  const payload = {
    ok: true,
    path: filePath,
    dryRun,
    editsApplied,
    replacements: totalReplacements,
    totalLinesBefore,
    totalLinesAfter,
    diff,
  };
  return { payload, updated, filePath };
}

async function statPathCore(config, args, { hash = true } = {}) {
  const action = "stat";
  const resolved = await config.resolveAllowedPath(args.path, { mustExist: false, accessMode: "read" });
  if (!(await pathExists(resolved))) {
    const payload = { ok: true, action, path: resolved, exists: false };
    return payload;
  }
  const real = await config.resolveAllowedPath(args.path, { mustExist: true, accessMode: "read" });
  const info = await stat(real);
  const type = info.isDirectory() ? "directory" : info.isFile() ? "file" : "other";
  const payload = {
    ok: true,
    action,
    path: real,
    exists: true,
    type,
    size: info.size,
    mtimeMs: Math.round(info.mtimeMs),
    mtimeIso: info.mtime.toISOString(),
    ...(hash && info.isFile() && info.size <= MAX_STAT_HASH_BYTES ? { sha256: await sha256File(real) } : {}),
  };
  return payload;
}

// ---------------------------------------------------------------------------
// batch_files: sequential multi-file read/write/edit/stat/list in one call.
// ---------------------------------------------------------------------------

const BATCH_MAX_OPERATIONS = 50;
const BATCH_MAX_INPUT_BYTES = 4 * 1024 * 1024;
const BATCH_MAX_RESULT_BYTES = 2 * 1024 * 1024;
const BATCH_OPS = ["read", "write", "edit", "stat", "list"];
export const BATCH_READ_OPS = new Set(["read", "stat", "list"]);
export const BATCH_WRITE_OPS = new Set(["write", "edit"]);
const BATCH_OP_FIELDS = Object.freeze({
  read: { required: ["path"], optional: ["encoding", "maxBytes", "startLine", "endLine"] },
  write: { required: ["path", "content"], optional: ["encoding", "mode"] },
  edit: { required: ["path", "edits"], optional: [] },
  stat: { required: ["path"], optional: [] },
  list: { required: ["path"], optional: ["depth"] },
});
// Numeric ranges live here instead of the schema to keep tools/list compact.
const BATCH_INT_RANGES = Object.freeze({
  maxBytes: [1, 1048576],
  startLine: [1, Infinity],
  endLine: [1, Infinity],
  depth: [1, 3],
});
const BATCH_DRY_RUN_WARNING = "dryRun: reflects on-disk state, not pending simulated writes in this batch.";

const BATCH_FILES_INPUT_SCHEMA = {
  type: "object",
  properties: {
    operations: {
      type: "array",
      items: {
        type: "object",
        properties: {
          op: { type: "string", enum: BATCH_OPS },
          path: { type: "string" },
          encoding: { type: "string", enum: ["utf8", "base64"] },
          maxBytes: { type: "integer" },
          startLine: { type: "integer" },
          endLine: { type: "integer" },
          content: { type: "string" },
          mode: { type: "string", enum: ["create", "overwrite", "append"] },
          edits: { type: "array", items: { type: "object" } },
          depth: { type: "integer" },
        },
        required: ["op", "path"],
        additionalProperties: false,
      },
    },
    continueOnError: { type: "boolean" },
    dryRun: { type: "boolean" },
    control_pin: { type: "string" },
  },
  required: ["operations"],
  additionalProperties: false,
};

export function resolveBatchFilesAccess(operations) {
  const list = Array.isArray(operations) ? operations : [];
  const needsRead = list.some((item) => BATCH_READ_OPS.has(item?.op));
  const needsWrite = list.some((item) => BATCH_WRITE_OPS.has(item?.op));
  return { needsRead, needsWrite, tier: needsWrite ? "write" : "read" };
}

// Mirrors EDIT_ITEM_SCHEMA (edit_file) without inlining it into the batch_files tools/list schema.
function assertBatchEditItem(edit, where) {
  const fail = (detail) => {
    throw new Error(`batch_files: ${where}: ${detail}`);
  };
  for (const key of Object.keys(edit)) {
    if (!Object.hasOwn(EDIT_ITEM_SCHEMA.properties, key)) fail(`field "${key}" is not allowed.`);
  }
  if (typeof edit.old_string !== "string" || edit.old_string.length === 0) fail("old_string must be a non-empty string.");
  if (typeof edit.new_string !== "string") fail("new_string must be a string.");
  if (edit.replace_all !== undefined && typeof edit.replace_all !== "boolean") fail("replace_all must be a boolean.");
  if (
    edit.expected_replacements !== undefined &&
    !(Number.isInteger(edit.expected_replacements) && edit.expected_replacements >= 1)
  ) {
    fail("expected_replacements must be an integer >= 1.");
  }
}

function validateBatchArgs(args) {
  const operations = args?.operations;
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new Error("batch_files: operations must be a non-empty array.");
  }
  if (operations.length > BATCH_MAX_OPERATIONS) {
    throw new Error(
      `batch_files: operations exceeds limit of ${BATCH_MAX_OPERATIONS} (got ${operations.length}). Split into multiple calls.`
    );
  }
  let inputBytes = 0;
  operations.forEach((item, index) => {
    const spec = BATCH_OP_FIELDS[item?.op];
    if (!spec) {
      throw new Error(`batch_files: operations[${index}]: unsupported op "${item?.op}".`);
    }
    for (const key of Object.keys(item)) {
      if (key === "op") continue;
      if (!spec.required.includes(key) && !spec.optional.includes(key)) {
        throw new Error(`batch_files: operations[${index}]: field "${key}" is not allowed for op "${item.op}".`);
      }
    }
    for (const key of spec.required) {
      if (item[key] === undefined) {
        throw new Error(`batch_files: operations[${index}]: field "${key}" is required for op "${item.op}".`);
      }
    }
    if (typeof item.path !== "string" || item.path.length === 0) {
      throw new Error(`batch_files: operations[${index}]: field "path" must be a non-empty string.`);
    }
    for (const [key, [min, max]] of Object.entries(BATCH_INT_RANGES)) {
      if (item[key] !== undefined && (item[key] < min || item[key] > max)) {
        const range = max === Infinity ? `>= ${min}` : `between ${min} and ${max}`;
        throw new Error(`batch_files: operations[${index}]: field "${key}" must be ${range}.`);
      }
    }
    if (item.op === "edit") {
      if (item.edits.length === 0 || item.edits.length > 50) {
        throw new Error(`batch_files: operations[${index}]: edits must contain 1-50 items (got ${item.edits.length}).`);
      }
      item.edits.forEach((edit, editIndex) => assertBatchEditItem(edit, `operations[${index}].edits[${editIndex}]`));
    }
    if (item.op === "write") inputBytes += Buffer.byteLength(String(item.content ?? ""), "utf8");
    if (item.op === "edit") {
      for (const edit of item.edits) {
        inputBytes +=
          Buffer.byteLength(String(edit?.old_string ?? ""), "utf8") + Buffer.byteLength(String(edit?.new_string ?? ""), "utf8");
      }
    }
  });
  if (inputBytes > BATCH_MAX_INPUT_BYTES) {
    throw new Error(
      `batch_files: total content size (${inputBytes} bytes) exceeds limit of ${BATCH_MAX_INPUT_BYTES} bytes (4 MiB). Split into multiple calls.`
    );
  }
  return operations;
}

function classifyBatchError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const raw = error && typeof error === "object" && typeof error.code === "string" ? error.code : "";
  if (raw) return { message, code: raw };
  if (/outside LOCAL_CONTROL_ROOTS/.test(message)) return { message, code: "OUTSIDE_ROOTS" };
  if (/Private runtime path/.test(message)) return { message, code: "PRIVATE_PATH" };
  return { message };
}

function isLineModeRead(args) {
  if (args.encoding === "base64" || args.byteOffset !== undefined) return false;
  return (
    args.startLine !== undefined ||
    args.endLine !== undefined ||
    args.maxLines !== undefined ||
    args.limit !== undefined ||
    args.withLineNumbers !== undefined ||
    args.offset !== undefined
  );
}

async function pendingOverlayKey(config, inputPath, ctx) {
  if (!ctx.overlay || ctx.overlay.size === 0) return "";
  try {
    const key = await config.resolveAllowedPath(inputPath, { mustExist: false, accessMode: "read" });
    return ctx.overlay.has(key) ? key : "";
  } catch {
    return "";
  }
}

function annotatePendingError(error, pending) {
  if (pending && error instanceof Error) {
    error.message = `${error.message} (dryRun: target only exists as a pending simulated write in this batch)`;
  }
  return error;
}

async function assertWritableParent(filePath) {
  let dir = path.dirname(filePath);
  for (;;) {
    const info = await stat(dir).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (info) {
      if (!info.isDirectory()) {
        throw withCode(new Error(`ENOTDIR: parent "${dir}" is not a directory.`), "ENOTDIR");
      }
      return;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

async function runBatchRead(config, op, ctx) {
  const pending = await pendingOverlayKey(config, op.path, ctx);
  if (ctx.budgetLeft < 1) {
    let filePath;
    try {
      filePath = await config.resolveAllowedPath(op.path, { mustExist: true, accessMode: "read" });
    } catch (error) {
      throw annotatePendingError(error, pending);
    }
    ctx.truncated = true;
    const cursor = isLineModeRead(op)
      ? { nextLine: Number(op.startLine ?? op.offset ?? 1) || 1 }
      : { nextOffset: Number(op.byteOffset ?? op.offset ?? 0) || 0 };
    return {
      path: filePath,
      encoding: op.encoding === "base64" ? "base64" : "utf8",
      bytesRead: 0,
      eof: false,
      truncated: true,
      budgetExhausted: true,
      ...cursor,
      content: "",
    };
  }
  const byteCap = op.encoding === "base64" ? Math.max(1, Math.floor((ctx.budgetLeft * 3) / 4)) : ctx.budgetLeft;
  let detail;
  try {
    detail = await readFileCore(config, op, { byteCap });
  } catch (error) {
    throw annotatePendingError(error, pending);
  }
  const { payload, byteLimited } = detail;
  ctx.budgetLeft = Math.max(0, ctx.budgetLeft - Buffer.byteLength(payload.content, "utf8"));
  if (byteLimited) ctx.truncated = true;
  return {
    ...payload,
    ...(byteLimited ? { budgetTruncated: true } : {}),
    ...(pending ? { warning: BATCH_DRY_RUN_WARNING } : {}),
  };
}

async function simulateBatchWrite(config, op, ctx) {
  const mode = op.mode || "overwrite";
  const encoding = op.encoding === "base64" ? "base64" : "utf8";
  const filePath = await config.resolveAllowedPath(op.path, { mustExist: false });
  const buffer = toWriteBuffer(op.content, encoding);
  let current = ctx.overlay.has(filePath) ? ctx.overlay.get(filePath) : undefined;
  let existsOnDisk = false;
  let diskSize = 0;
  if (current === undefined) {
    const info = await stat(filePath).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (info) {
      if (!info.isFile()) {
        throw withCode(
          new Error(`Target "${filePath}" is not a regular file.`),
          info.isDirectory() ? "EISDIR" : "NOT_A_FILE"
        );
      }
      existsOnDisk = true;
      diskSize = info.size;
    } else {
      await assertWritableParent(filePath);
    }
  }
  const exists = current !== undefined || existsOnDisk;
  if (mode === "create" && exists) {
    throw withCode(new Error(`EEXIST: file already exists, open '${filePath}'`), "EEXIST");
  }
  let totalSize = buffer.length;
  if (mode === "append") {
    if (current === undefined && existsOnDisk && diskSize <= MAX_LINE_READ_FILE_BYTES) {
      current = await readFile(filePath);
    }
    totalSize = (current ? current.length : diskSize) + buffer.length;
    if (current !== undefined || !existsOnDisk) {
      ctx.overlay.set(filePath, Buffer.concat([current || Buffer.alloc(0), buffer]));
    }
  } else {
    ctx.overlay.set(filePath, buffer);
  }
  return {
    path: filePath,
    mode,
    encoding,
    dryRun: true,
    wouldCreate: !exists,
    bytesWritten: buffer.length,
    totalSize,
    sha256: sha256Buffer(buffer),
  };
}

async function runBatchEdit(config, op, ctx) {
  const editArgs = { path: op.path, edits: op.edits };
  if (ctx.overlay) {
    const key = await config.resolveAllowedPath(op.path, { mustExist: false });
    const { payload, updated } = await editFileCore(config, editArgs, { dryRun: true, overlay: ctx.overlay });
    const buf = Buffer.from(updated, "utf8");
    ctx.overlay.set(key, buf);
    return { ...payload, bytesWritten: buf.length, sha256: sha256Buffer(buf) };
  }
  const { payload, updated } = await editFileCore(config, editArgs, { dryRun: false });
  const buf = Buffer.from(updated, "utf8");
  return { ...payload, bytesWritten: buf.length, sha256: sha256Buffer(buf) };
}

async function runBatchStat(config, op, ctx) {
  const pending = await pendingOverlayKey(config, op.path, ctx);
  const payload = await statPathCore(config, op, { hash: false });
  return pending ? { ...payload, warning: BATCH_DRY_RUN_WARNING } : payload;
}

async function runBatchList(config, op, ctx) {
  const payload = await listDirectoryCore(config, op);
  let entries = payload.entries;
  let size = Buffer.byteLength(JSON.stringify(entries), "utf8");
  let budgetTruncated = false;
  if (size > ctx.budgetLeft) {
    const kept = [];
    let used = 2;
    for (const entry of entries) {
      const entrySize = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
      if (used + entrySize > ctx.budgetLeft) break;
      kept.push(entry);
      used += entrySize;
    }
    entries = kept;
    size = used;
    budgetTruncated = true;
    ctx.truncated = true;
  }
  ctx.budgetLeft = Math.max(0, ctx.budgetLeft - size);
  if (!budgetTruncated) return payload;
  return {
    ...payload,
    count: entries.length,
    truncated: true,
    hasMore: true,
    nextOffset: payload.offset + entries.length,
    budgetTruncated: true,
    entries,
  };
}

function runBatchOp(config, op, ctx) {
  switch (op.op) {
    case "read":
      return runBatchRead(config, op, ctx);
    case "write":
      return ctx.overlay ? simulateBatchWrite(config, op, ctx) : writeFileCore(config, op);
    case "edit":
      return runBatchEdit(config, op, ctx);
    case "stat":
      return runBatchStat(config, op, ctx);
    case "list":
      return runBatchList(config, op, ctx);
    default:
      throw new Error(`Unsupported op "${op.op}".`);
  }
}

async function executeBatchOperations(config, operations, { continueOnError = true, dryRun = false } = {}) {
  const ctx = { budgetLeft: BATCH_MAX_RESULT_BYTES, overlay: dryRun ? new Map() : null, truncated: false };
  const results = [];
  let stoppedAt = null;
  for (let index = 0; index < operations.length; index += 1) {
    const op = operations[index];
    if (stoppedAt !== null) {
      results.push({
        index,
        op: op.op,
        path: op.path,
        ok: false,
        status: "skipped",
        error: `Skipped: operations[${stoppedAt}] failed and continueOnError is false.`,
      });
      continue;
    }
    try {
      const payload = await runBatchOp(config, op, ctx);
      const { ok: _ok, action: _action, path: resolvedPath, ...rest } = payload;
      results.push({ index, op: op.op, path: resolvedPath ?? payload.root ?? op.path, ok: true, status: "ok", ...rest });
    } catch (error) {
      const { message, code } = classifyBatchError(error);
      results.push({ index, op: op.op, path: op.path, ok: false, status: "error", ...(code ? { code } : {}), error: message });
      if (!continueOnError) stoppedAt = index;
    }
  }
  const succeeded = results.filter((item) => item.status === "ok").length;
  const failed = results.filter((item) => item.status === "error").length;
  const skipped = results.filter((item) => item.status === "skipped").length;
  return {
    ok: failed === 0 && skipped === 0,
    total: operations.length,
    succeeded,
    failed,
    skipped,
    dryRun,
    continueOnError,
    truncated: ctx.truncated,
    ...(stoppedAt !== null ? { stoppedAt } : {}),
    results,
  };
}

function renderBatchReadLine(item) {
  let range;
  if (item.budgetExhausted) range = "not read";
  else if (item.totalLines !== undefined) range = `lines ${item.startLine}-${item.endLine}/${item.totalLines}`;
  else range = `bytes ${item.byteOffset ?? 0}+${item.bytesRead}/${item.size}`;
  const cursor =
    item.nextLine !== undefined && item.nextLine !== null
      ? `nextLine=${item.nextLine}`
      : item.nextOffset !== undefined && item.nextOffset !== null
        ? `nextOffset=${item.nextOffset}`
        : "";
  const flags = [
    item.encoding === "base64" ? "base64" : "",
    item.eof ? "eof" : "",
    item.truncated ? `truncated${cursor ? `, ${cursor}` : ""}` : "",
    item.budgetTruncated ? "2 MiB batch budget reached" : "",
    item.budgetExhausted ? "2 MiB batch budget exhausted" : "",
  ].filter(Boolean);
  return `[${item.index}] read OK ${item.path} (${[range, ...flags].join(", ")})`;
}

function renderBatchText(summary) {
  const head = [
    `batch_files${summary.dryRun ? " (dryRun, nothing written)" : ""}: ${summary.total} ops`,
    `${summary.succeeded} ok`,
    `${summary.failed} failed`,
    `${summary.skipped} skipped`,
    ...(summary.truncated ? ["output truncated by 2 MiB budget"] : []),
  ].join(" · ");
  const parts = [head];
  for (const item of summary.results) {
    if (item.status === "skipped") {
      parts.push(`[${item.index}] ${item.op} SKIPPED ${item.path} (continueOnError=false)`);
      continue;
    }
    if (item.status === "error") {
      parts.push(`[${item.index}] ${item.op} ERROR ${item.path}${item.code ? ` [${item.code}]` : ""} ${item.error}`);
      continue;
    }
    if (item.op === "read") {
      parts.push(renderBatchReadLine(item));
      if (item.warning) parts.push(`warning: ${item.warning}`);
      if (item.content) parts.push(item.content);
    } else if (item.op === "write") {
      parts.push(
        `[${item.index}] write OK ${item.path} mode=${item.mode} bytes=${item.bytesWritten} size=${item.totalSize} sha256=${item.sha256}${
          item.dryRun ? ` (dryRun${item.wouldCreate ? ", would create" : ""})` : ""
        }`
      );
    } else if (item.op === "edit") {
      parts.push(
        `[${item.index}] edit OK ${item.path} edits=${item.editsApplied} replacements=${item.replacements} bytes=${item.bytesWritten} sha256=${item.sha256}${
          item.dryRun ? " (dryRun)" : ""
        }`
      );
      if (item.diff) parts.push(item.diff);
    } else if (item.op === "stat") {
      parts.push(
        item.exists
          ? `[${item.index}] stat OK ${item.path} type=${item.type} size=${item.size} mtime=${item.mtimeIso}`
          : `[${item.index}] stat OK ${item.path} exists=false`
      );
      if (item.warning) parts.push(`warning: ${item.warning}`);
    } else if (item.op === "list") {
      parts.push(
        `[${item.index}] list OK ${item.path} (${item.count} entries${item.hasMore ? `, more: nextOffset=${item.nextOffset}` : ""})`
      );
      for (const entry of item.entries || []) {
        parts.push(`${entry.type === "directory" ? "d" : entry.type === "symlink" ? "l" : "f"} ${entry.path}`);
      }
    }
  }
  return parts.join("\n");
}

function summarizeBatchForAudit(args, result) {
  const ops = { read: 0, write: 0, edit: 0, stat: 0, list: 0 };
  const list = Array.isArray(args?.operations) ? args.operations : [];
  for (const item of list) {
    if (item && Object.hasOwn(ops, item.op)) ops[item.op] += 1;
  }
  const summary = result && !result.isError ? result.structuredContent : null;
  return {
    batch: {
      total: list.length,
      ops,
      succeeded: Number(summary?.succeeded ?? 0) || 0,
      failed: Number(summary?.failed ?? 0) || 0,
      skipped: Number(summary?.skipped ?? 0) || 0,
      dryRun: Boolean(args?.dryRun),
      access: resolveBatchFilesAccess(list).tier,
      truncated: Boolean(summary?.truncated),
    },
  };
}

export function createFilesystemTools({ config, auth }) {
  return [
    {
      name: "list_directory",
      title: "List directory",
      description: "List directory (depth 1-3).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          depth: { type: "integer", minimum: 1, maximum: 3 },
          includeHidden: { type: "boolean" },
          offset: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1, maximum: 2000 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Listing local directory", "Local directory listing ready"),
      async handler(args, { authContext }) {
        auth.requireReadAuth(authContext);
        const payload = await listDirectoryCore(config, args);
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "read_file",
      title: "Read file",
      description: "Read file (lines/bytes).",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1 },
          encoding: { type: "string", enum: ["utf8", "base64"] },
          maxBytes: { type: "integer", minimum: 1, maximum: 1048576 },
          offset: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1, maximum: 2000 },
          byteOffset: { type: "integer", minimum: 0 },
          startLine: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 },
          maxLines: { type: "integer", minimum: 1, maximum: 2000 },
          withLineNumbers: { type: "boolean" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Reading local file", "Local file read"),
      async handler(args, { authContext }) {
        auth.requireReadAuth(authContext);
        const { payload } = await readFileCore(config, args);
        return okResult(payload.content, payload);
      },
    },
    {
      name: "write_file",
      title: "Write file",
      description: "Write/append UTF-8 or base64 file.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1 },
          content: { type: "string" },
          encoding: { type: "string", enum: ["utf8", "base64"] },
          mode: { type: "string", enum: ["create", "overwrite", "append"] },
          control_pin: { type: "string" },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Writing local file", "Local file write finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext);
        const payload = await writeFileCore(config, args);
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "edit_file",
      title: "Edit file (partial replace)",
      description: "Apply old_string, edits[], or line-range edits.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1 },
          old_string: { type: "string" },
          new_string: { type: "string" },
          replace_all: { type: "boolean" },
          expected_replacements: { type: "integer", minimum: 1 },
          edits: {
            type: "array",
            minItems: 1,
            maxItems: 50,
            items: EDIT_ITEM_SCHEMA,
          },
          startLine: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 0 },
          content: { type: "string" },
          dryRun: { type: "boolean" },
          control_pin: { type: "string" },
        },
        required: ["path"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Editing local file", "Local file edit finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext);
        const { payload } = await editFileCore(config, args);
        return okResult(payload.diff || JSON.stringify(payload), payload);
      },
    },
    {
      name: "apply_patch",
      title: "Apply patch",
      description: "Atomically apply a multi-file '*** Begin Patch' or unified diff patch.",
      inputSchema: {
        type: "object",
        properties: {
          patch: { type: "string", minLength: 1 },
          cwd: { type: "string" },
          dryRun: { type: "boolean" },
          control_pin: { type: "string" },
        },
        required: ["patch"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
      _meta: toolMeta("Applying structured patch", "Structured patch applied", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext);
        const payload = await applyPatchOperations({
          patch: args.patch,
          cwd: args.cwd,
          dryRun: Boolean(args.dryRun),
          resolvePath: (candidate, opts) => config.resolveAllowedPath(candidate, opts),
        });
        return okResult(JSON.stringify(payload), payload);
      },
    },
    {
      name: "batch_files",
      title: "Batch file operations",
      description:
        "Batch read/write/edit/stat/list multiple files in ONE call (max 50 ops, sequential, not atomic). Prefer over repeated single-file calls; apply_patch for atomic patches.",
      inputSchema: BATCH_FILES_INPUT_SCHEMA,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
      _meta: {
        ...toolMeta("Running batch file operations", "Batch file operations finished", CONTROL_SECURITY_SCHEMES),
        "localmcp/accessTier": { default: "read", escalatesOn: ["write", "edit"] },
      },
      auditSummary: summarizeBatchForAudit,
      async handler(args, { authContext }) {
        const operations = validateBatchArgs(args);
        const access = resolveBatchFilesAccess(operations);
        if (access.needsRead) auth.requireReadAuth(authContext);
        if (access.needsWrite) {
          auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext);
        }
        const summary = await executeBatchOperations(config, operations, {
          continueOnError: args.continueOnError !== false,
          dryRun: Boolean(args.dryRun),
        });
        return okResult(renderBatchText(summary), summary);
      },
    },
    {
      name: "transfer_file",
      title: "Transfer and manage files",
      description: "Stat, chunks, copy/move/delete, or URL transfer.",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["stat", "read_chunk", "write_chunk", "copy", "move", "delete", "download_url", "upload_url"],
          },
          path: { type: "string", minLength: 1 },
          destination: { type: "string", minLength: 1 },
          offset: { type: "integer", minimum: 0 },
          length: { type: "integer", minimum: 1, maximum: MAX_TRANSFER_CHUNK_BYTES },
          dataBase64: { type: "string" },
          truncate: { type: "boolean" },
          eof: { type: "boolean" },
          expectedChunkSha256: { type: "string" },
          expectedFileSha256: { type: "string" },
          overwrite: { type: "boolean" },
          recursive: { type: "boolean" },
          url: { type: "string", minLength: 1 },
          method: { type: "string", enum: ["PUT", "POST"] },
          multipartField: { type: "string", minLength: 1 },
          contentType: { type: "string" },
          headers: { type: "object", additionalProperties: { type: "string" } },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 120000 },
          control_pin: { type: "string" },
        },
        required: ["action", "path"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
      _meta: toolMeta("Running file transfer operation", "File transfer operation finished", CONTROL_SECURITY_SCHEMES),
      async handler(args, { authContext }) {
        const action = args.action;

        if (action === "stat") {
          auth.requireReadAuth(authContext);
          const payload = await statPathCore(config, args);
          return okResult(JSON.stringify(payload, null, 2), payload);
        }

        if (action === "read_chunk") {
          auth.requireReadAuth(authContext);
          const filePath = await config.resolveAllowedPath(args.path, { mustExist: true, accessMode: "read" });
          const info = await stat(filePath);
          if (!info.isFile()) {
            throw new Error(`Target "${filePath}" is not a regular file.`);
          }
          const offset = Math.max(0, Number(args.offset ?? 0) || 0);
          const length = Math.min(Math.max(Number(args.length ?? 262144) || 262144, 1), MAX_TRANSFER_CHUNK_BYTES);
          if (offset >= info.size) {
            const payload = {
              ok: true,
              action,
              path: filePath,
              offset,
              bytesRead: 0,
              nextOffset: info.size,
              totalSize: info.size,
              eof: true,
              chunkSha256: sha256Buffer(Buffer.alloc(0)),
              dataBase64: "",
            };
            return okResult(JSON.stringify(payload, null, 2), payload);
          }

          const readSize = Math.min(info.size - offset, length);
          const handle = await open(filePath, "r");
          let buf;
          try {
            buf = Buffer.alloc(readSize);
            const { bytesRead } = await handle.read(buf, 0, readSize, offset);
            buf = buf.subarray(0, bytesRead);
          } finally {
            await handle.close();
          }
          const nextOffset = offset + buf.length;
          const payload = {
            ok: true,
            action,
            path: filePath,
            offset,
            bytesRead: buf.length,
            nextOffset,
            totalSize: info.size,
            eof: nextOffset >= info.size,
            chunkSha256: sha256Buffer(buf),
            dataBase64: buf.toString("base64"),
          };
          return okResult(JSON.stringify(payload, null, 2), payload);
        }

        // All remaining actions mutate the filesystem or transfer data externally.
        auth.requireCapability("ALLOW_WRITES", config.state.allowWrites, args.control_pin, authContext);

        if (action === "write_chunk") {
          if (typeof args.dataBase64 !== "string") {
            throw new Error("dataBase64 is required for write_chunk.");
          }
          const filePath = await config.resolveAllowedPath(args.path, { mustExist: false });
          await mkdir(path.dirname(filePath), { recursive: true });
          const buf = Buffer.from(args.dataBase64.replace(/\s+/g, ""), "base64");
          const chunkSha256 = sha256Buffer(buf);
          if (args.expectedChunkSha256 && chunkSha256 !== args.expectedChunkSha256.toLowerCase()) {
            throw new Error(`Chunk SHA-256 mismatch: expected ${args.expectedChunkSha256}, got ${chunkSha256}.`);
          }

          const offset = Math.max(0, Number(args.offset ?? 0) || 0);
          const truncate = Boolean(args.truncate);
          const exists = await pathExists(filePath);
          const handle = await open(filePath, truncate || !exists ? "w+" : "r+");
          try {
            if (buf.length > 0) {
              await handle.write(buf, 0, buf.length, offset);
            }
          } finally {
            await handle.close();
          }

          const info = await stat(filePath);
          let fileSha256;
          if (args.eof || args.expectedFileSha256) {
            fileSha256 = await sha256File(filePath);
            if (args.expectedFileSha256 && fileSha256 !== args.expectedFileSha256.toLowerCase()) {
              throw new Error(`File SHA-256 mismatch: expected ${args.expectedFileSha256}, got ${fileSha256}.`);
            }
          }

          const payload = {
            ok: true,
            action,
            path: filePath,
            offset,
            bytesWritten: buf.length,
            nextOffset: offset + buf.length,
            totalSize: info.size,
            chunkSha256,
            ...(fileSha256 ? { fileSha256 } : {}),
            eof: Boolean(args.eof),
          };
          return okResult(JSON.stringify(payload, null, 2), payload);
        }

        if (action === "copy" || action === "move") {
          if (!args.destination) {
            throw new Error(`destination is required for ${action}.`);
          }
          const srcPath = await config.resolveAllowedPath(args.path, { mustExist: true });
          const destPath = await config.resolveAllowedPath(args.destination, { mustExist: false });
          if (!args.overwrite && (await pathExists(destPath))) {
            throw new Error(`Destination "${destPath}" already exists. Set overwrite: true to replace it.`);
          }
          await mkdir(path.dirname(destPath), { recursive: true });
          const srcInfo = await stat(srcPath);

          if (action === "copy") {
            if (srcInfo.isDirectory() && !args.recursive) {
              throw new Error(`Source "${srcPath}" is a directory. Set recursive: true to copy directories.`);
            }
            await cp(srcPath, destPath, { recursive: Boolean(args.recursive), force: Boolean(args.overwrite) });
          } else {
            if (args.overwrite && (await pathExists(destPath))) {
              await rm(destPath, { recursive: true, force: true });
            }
            try {
              await rename(srcPath, destPath);
            } catch (error) {
              if (error?.code !== "EXDEV") throw error;
              await cp(srcPath, destPath, { recursive: true, force: true });
              await rm(srcPath, { recursive: true, force: true });
            }
          }

          const destInfo = await stat(destPath);
          const payload = {
            ok: true,
            action,
            source: srcPath,
            destination: destPath,
            type: destInfo.isDirectory() ? "directory" : "file",
            size: destInfo.size,
          };
          return okResult(JSON.stringify(payload, null, 2), payload);
        }

        if (action === "delete") {
          const targetPath = await config.resolveAllowedPath(args.path, { mustExist: true });
          const info = await stat(targetPath);
          if (info.isDirectory() && !args.recursive) {
            throw new Error(`Target "${targetPath}" is a directory. Set recursive: true to delete it.`);
          }
          await rm(targetPath, { recursive: Boolean(args.recursive), force: false });
          const payload = {
            ok: true,
            action,
            path: targetPath,
            deletedType: info.isDirectory() ? "directory" : "file",
          };
          return okResult(JSON.stringify(payload, null, 2), payload);
        }

        if (action === "download_url") {
          if (!args.url) {
            throw new Error("url is required for download_url.");
          }
          const parsedUrl = new URL(args.url);
          if (!["http:", "https:"].includes(parsedUrl.protocol)) {
            throw new Error(`Unsupported URL protocol "${parsedUrl.protocol}". Only http and https are allowed.`);
          }
          const destPath = await config.resolveAllowedPath(args.path, { mustExist: false });
          if (!args.overwrite && (await pathExists(destPath))) {
            throw new Error(`Destination "${destPath}" already exists. Set overwrite: true to replace it.`);
          }
          await mkdir(path.dirname(destPath), { recursive: true });

          const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 30000) || 30000, 1000), 120000);
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const response = await fetch(parsedUrl, {
              headers: args.headers || {},
              redirect: "follow",
              signal: controller.signal,
            });
            if (!response.ok) {
              throw new Error(`Download failed with HTTP ${response.status} ${response.statusText}`);
            }
            if (!response.body) {
              throw new Error("Response body is empty.");
            }
            const contentLength = Number(response.headers.get("content-length") || 0);
            if (contentLength > MAX_DOWNLOAD_BYTES) {
              throw new Error(`Remote file (${contentLength} bytes) exceeds download limit (${MAX_DOWNLOAD_BYTES} bytes).`);
            }

            const hash = createHash("sha256");
            let totalBytes = 0;
            const reader = Readable.fromWeb(response.body);
            const ws = createWriteStream(destPath);
            reader.on("data", chunk => {
              totalBytes += chunk.length;
              if (totalBytes > MAX_DOWNLOAD_BYTES) {
                reader.destroy(new Error(`Download exceeded maximum allowed size (${MAX_DOWNLOAD_BYTES} bytes).`));
                return;
              }
              hash.update(chunk);
            });
            await pipeline(reader, ws);

            const fileSha256 = hash.digest("hex");
            if (args.expectedFileSha256 && fileSha256 !== args.expectedFileSha256.toLowerCase()) {
              await rm(destPath, { force: true });
              throw new Error(`Downloaded file SHA-256 mismatch: expected ${args.expectedFileSha256}, got ${fileSha256}.`);
            }

            const payload = {
              ok: true,
              action,
              url: response.url || args.url,
              path: destPath,
              status: response.status,
              contentType: response.headers.get("content-type") || "",
              bytesWritten: totalBytes,
              sha256: fileSha256,
            };
            return okResult(JSON.stringify(payload, null, 2), payload);
          } finally {
            clearTimeout(timer);
          }
        }

        if (action === "upload_url") {
          if (!args.url) {
            throw new Error("url is required for upload_url.");
          }
          const parsedUrl = new URL(args.url);
          if (!["http:", "https:"].includes(parsedUrl.protocol)) {
            throw new Error(`Unsupported URL protocol "${parsedUrl.protocol}". Only http and https are allowed.`);
          }
          const srcPath = await config.resolveAllowedPath(args.path, { mustExist: true });
          const info = await stat(srcPath);
          if (!info.isFile()) {
            throw new Error(`Source "${srcPath}" is not a regular file.`);
          }
          if (info.size > MAX_UPLOAD_BYTES) {
            throw new Error(`File size (${info.size} bytes) exceeds upload_url limit (${MAX_UPLOAD_BYTES} bytes).`);
          }

          const fileBuf = await readFile(srcPath);
          const fileSha256 = sha256Buffer(fileBuf);
          const method = args.method || (args.multipartField ? "POST" : "PUT");
          const headers = { ...(args.headers || {}) };
          let body;

          if (args.multipartField) {
            const form = new FormData();
            const blob = new Blob([fileBuf], { type: args.contentType || "application/octet-stream" });
            form.append(args.multipartField, blob, path.basename(srcPath));
            body = form;
          } else {
            if (!Object.keys(headers).some(k => k.toLowerCase() === "content-type")) {
              headers["content-type"] = args.contentType || "application/octet-stream";
            }
            body = fileBuf;
          }

          const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 30000) || 30000, 1000), 120000);
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const response = await fetch(parsedUrl, {
              method,
              headers,
              body,
              redirect: "follow",
              signal: controller.signal,
            });
            let responseBodyError = null;
            const responseTextRaw = await response.text().catch((err) => {
              responseBodyError = err instanceof Error ? err.message : String(err);
              return "";
            });
            if (!response.ok) {
              const detail = responseBodyError ? `[body read failed: ${responseBodyError}]` : responseTextRaw.slice(0, 300);
              throw new Error(`Upload failed with HTTP ${response.status} ${response.statusText}: ${detail}`);
            }
            const responseTruncated = responseTextRaw.length > 2000;
            const responseText = responseTruncated ? `${responseTextRaw.slice(0, 2000)}... [truncated]` : responseTextRaw;
            const payload = {
              ok: true,
              action,
              url: response.url || args.url,
              method,
              path: srcPath,
              status: response.status,
              bytesSent: fileBuf.length,
              sha256: fileSha256,
              responseText,
              ...(responseTruncated ? { responseTruncated: true } : {}),
              ...(responseBodyError ? { warnings: [`Failed to read response body: ${responseBodyError}`] } : {}),
            };
            return okResult(JSON.stringify(payload, null, 2), payload);
          } finally {
            clearTimeout(timer);
          }
        }

        throw new Error(`Unsupported transfer_file action: ${action}`);
      },
    },
    {
      name: "search_files",
      title: "Search files and content",
      description: "Indexed file/content search.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          pattern: { type: "string" },
          query: { type: "string" },
          isRegex: { type: "boolean" },
          caseSensitive: { type: "boolean" },
          includeHidden: { type: "boolean" },
          maxResults: { type: "integer", minimum: 1, maximum: 500 },
          offset: { type: "integer", minimum: 0 },
          extensions: {
            type: "array",
            items: { type: "string" },
          },
          fileType: { type: "string", enum: ["file", "dir", "any"] },
          modifiedAfter: { type: "string" },
          modifiedBefore: { type: "string" },
          createdAfter: { type: "string" },
          createdBefore: { type: "string" },
          maxDepth: { type: "integer", minimum: 1 },
          sortBy: { type: "string", enum: ["relevance", "mtime", "ctime", "size", "name"] },
          sortOrder: { type: "string", enum: ["asc", "desc"] },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      _meta: toolMeta("Searching local files", "Local file search ready"),
      async handler(args, { authContext }) {
        auth.requireReadAuth(authContext);
        const searchOpts = normalizeSearchOptions(args);
        const rootDir = await config.resolveAllowedPath(args.path || ".", { mustExist: true, accessMode: "read" });
        const maxResults = Math.min(Math.max(Number(args.maxResults ?? 150) || 150, 1), 500);
        const offset = Math.max(0, Math.trunc(Number(args.offset ?? 0) || 0));
        const includeHidden = Boolean(args.includeHidden);
        const caseSensitive = Boolean(args.caseSensitive);
        const hasQuery = Boolean(searchOpts.query);
        const effectiveMaxDepth = searchOpts.maxDepth ?? Infinity;

        let regex = null;
        if (hasQuery && args.isRegex) {
          regex = new RegExp(searchOpts.query, caseSensitive ? "" : "i");
        }
        const queryLower = hasQuery && !args.isRegex && !caseSensitive ? searchOpts.query.toLowerCase() : null;

        const matches = [];
        let truncated = false;
        let filesScanned = 0;
        let dirsVisited = 0;
        let unreadableDirs = 0;
        let unreadableFiles = 0;
        let skippedLargeFiles = 0;
        let contentHitsSeen = 0;
        let fileHitsSeen = 0;
        let engine = "walk";

        async function scanFileForQuery(fullPath, relPath, existingMeta = null) {
          let meta = existingMeta;
          if (!meta || !Number.isFinite(meta.size) || !Number.isFinite(meta.mtimeMs)) {
            let info;
            try {
              info = await stat(fullPath);
            } catch (err) {
              if (err?.code !== "ENOENT") unreadableFiles += 1;
              return;
            }
            meta = extractStatMetadata(info);
          }
          if (meta.isDirectory) return;
          if (!matchesTimeFilters(meta, searchOpts)) return;
          if (meta.size > MAX_SEARCH_FILE_BYTES) {
            skippedLargeFiles += 1;
            return;
          }

          let buf;
          try {
            buf = await readFile(fullPath);
          } catch (err) {
            if (err?.code !== "ENOENT") unreadableFiles += 1;
            return;
          }
          if (buf.includes(0)) return;

          filesScanned += 1;
          const formattedMeta = formatSearchMatchMeta(meta);
          const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            const hit = regex
              ? regex.test(line)
              : caseSensitive
                ? line.includes(searchOpts.query)
                : line.toLowerCase().includes(queryLower);
            if (hit) {
              contentHitsSeen += 1;
              if (contentHitsSeen <= offset) continue;
              if (matches.length >= maxResults) {
                truncated = true;
                return;
              }
              matches.push({
                path: relPath,
                line: i + 1,
                text: line.length > 300 ? `${line.slice(0, 300)}...` : line,
                ...formattedMeta,
              });
            }
          }
        }

        const collectedCandidates = [];
        let candidateLimitHit = false;
        const collectBeforeSort = searchOpts.needsFullSort;

        async function visit(currentDir, depth = 1, maxDirs = Infinity) {
          if (truncated || candidateLimitHit || dirsVisited >= maxDirs) return;
          dirsVisited += 1;
          let dirents;
          try {
            dirents = await readdir(currentDir, { withFileTypes: true });
          } catch (err) {
            if (depth === 1) throw err;
            unreadableDirs += 1;
            return;
          }
          dirents.sort((a, b) => a.name.localeCompare(b.name));

          for (const dirent of dirents) {
            if (truncated || candidateLimitHit) return;
            if (!includeHidden && (dirent.name.startsWith(".") || DEFAULT_SKIP_DIRS.has(dirent.name))) {
              continue;
            }
            const fullPath = path.join(currentDir, dirent.name);
            try { config.assertPublicPath(fullPath); } catch { continue; }
            const relPath = path.relative(rootDir, fullPath).replaceAll("\\", "/");
            const isSymlink = dirent.isSymbolicLink();
            let isDir = dirent.isDirectory();
            let isFile = dirent.isFile();
            let symlinkMeta = null;

            if (isSymlink) {
              try {
                symlinkMeta = extractStatMetadata(await stat(fullPath));
                isDir = symlinkMeta.isDirectory;
                isFile = !isDir;
              } catch (err) {
                if (err?.code && err.code !== "ENOENT") unreadableFiles += 1;
                continue;
              }
            }

            if ((isDir || isFile) && matchesFileType(isDir, searchOpts.fileType)) {
              const nameOk = matchesFilePattern(relPath, dirent.name, searchOpts.pattern)
                && matchesExtensions(dirent.name, searchOpts.extensions);
              if (nameOk) {
                let meta = symlinkMeta;
                if (!meta) {
                  try {
                    meta = extractStatMetadata(await stat(fullPath));
                  } catch (err) {
                    if (err?.code && err.code !== "ENOENT") unreadableFiles += 1;
                    if (!searchOpts.hasTimeFilter && !searchOpts.needsStatForSort && !hasQuery) {
                      meta = { isDirectory: isDir, mtimeMs: null, birthtimeMs: null, size: isDir ? 0 : null };
                    }
                  }
                }

                if (meta && matchesTimeFilters(meta, searchOpts)) {
                  if (!hasQuery) {
                    if (collectBeforeSort) {
                      if (collectedCandidates.length >= MAX_SORT_CANDIDATES) {
                        candidateLimitHit = true;
                      } else {
                        collectedCandidates.push({ path: relPath, fullPath, ...meta });
                      }
                    } else {
                      fileHitsSeen += 1;
                      if (fileHitsSeen > offset) {
                        if (matches.length >= maxResults) {
                          truncated = true;
                          return;
                        }
                        matches.push({ path: relPath, fullPath, ...formatSearchMatchMeta(meta) });
                      }
                    }
                  } else if (!meta.isDirectory) {
                    if (collectBeforeSort) {
                      if (collectedCandidates.length >= MAX_SORT_CANDIDATES) {
                        candidateLimitHit = true;
                      } else {
                        collectedCandidates.push({ path: relPath, fullPath, ...meta });
                      }
                    } else {
                      await scanFileForQuery(fullPath, relPath, meta);
                    }
                  }
                }
              }
            }

            if (isDir && !isSymlink && depth < effectiveMaxDepth && dirsVisited < maxDirs) {
              await visit(fullPath, depth + 1, maxDirs);
            }
          }
        }

        async function finalizeWalkCandidates() {
          if (!collectBeforeSort || collectedCandidates.length === 0) return;
          const sorted = sortSearchEntries(collectedCandidates, {
            sortBy: searchOpts.sortBy,
            sortOrder: searchOpts.sortOrder,
            pattern: searchOpts.pattern,
          });
          if (!hasQuery) {
            if (sorted.length > offset + maxResults || candidateLimitHit) {
              truncated = true;
            }
            for (const item of sorted.slice(offset, offset + maxResults)) {
              matches.push({
                path: item.path,
                fullPath: item.fullPath,
                ...formatSearchMatchMeta(item),
              });
            }
          } else {
            for (const item of sorted) {
              if (truncated) break;
              await scanFileForQuery(item.fullPath, item.path, item);
            }
            if (candidateLimitHit) truncated = true;
          }
        }

        const canUseFastIndex = !hasQuery || Boolean(searchOpts.pattern) || searchOpts.extensions.length > 0;
        const fastRes = canUseFastIndex
          ? await fastSearchCandidateFiles({
              rootDir,
              pattern: searchOpts.pattern,
              includeHidden,
              maxResults,
              offset: hasQuery ? 0 : offset,
              forContentScan: hasQuery,
              fileType: searchOpts.fileType,
              extensions: searchOpts.extensions,
              modifiedAfterMs: searchOpts.modifiedAfterMs,
              modifiedBeforeMs: searchOpts.modifiedBeforeMs,
              createdAfterMs: searchOpts.createdAfterMs,
              createdBeforeMs: searchOpts.createdBeforeMs,
              maxDepth: searchOpts.maxDepth,
              sortBy: searchOpts.sortBy,
              sortOrder: searchOpts.sortOrder,
              needsFullSort: searchOpts.needsFullSort,
              assertPublicPath: (p) => config.assertPublicPath(p),
              matchesFilePattern,
              skipDirs: DEFAULT_SKIP_DIRS,
              artifactDir: config.state.artifactDir,
              allowedRoots: config.state.allowedRoots,
            })
          : null;

        if (fastRes && (fastRes.matches.length > 0 || (offset > 0 && !fastRes.authoritativeZero && fastRes.truncated === false && !hasQuery))) {
          engine = fastRes.engine;
          if (!hasQuery) {
            for (const item of fastRes.matches) {
              matches.push({
                path: item.path,
                fullPath: item.fullPath,
                ...formatSearchMatchMeta(item),
              });
            }
            truncated = fastRes.truncated;
          } else {
            for (const cand of fastRes.matches) {
              if (truncated) break;
              await scanFileForQuery(cand.fullPath, cand.path, cand);
            }
          }
        } else if (fastRes && fastRes.matches.length === 0) {
          const dirCap = fastRes.authoritativeZero ? 150 : Infinity;
          await visit(rootDir, 1, dirCap);
          await finalizeWalkCandidates();
          if (Number.isFinite(dirCap) && dirsVisited >= dirCap && !truncated) {
            truncated = true;
          }
          if (matches.length === 0 && fastRes.authoritativeZero && !truncated) {
            engine = fastRes.engine;
          }
        } else {
          await visit(rootDir, 1);
          await finalizeWalkCandidates();
        }

        const totalUnreadableFiles = unreadableFiles + (fastRes?.unreadableFiles || 0);
        const warnings = [];
        if (unreadableDirs > 0) warnings.push(`Skipped ${unreadableDirs} unreadable subdirectory(s).`);
        if (totalUnreadableFiles > 0) warnings.push(`Skipped ${totalUnreadableFiles} unreadable file(s).`);
        if (skippedLargeFiles > 0) warnings.push(`Skipped ${skippedLargeFiles} file(s) exceeding ${MAX_SEARCH_FILE_BYTES} bytes during content scan.`);

        const payload = {
          root: rootDir,
          mode: hasQuery ? "content" : "files",
          engine,
          filesScanned,
          offset,
          count: matches.length,
          truncated,
          hasMore: truncated,
          nextOffset: truncated ? offset + matches.length : null,
          matches,
          ...(warnings.length > 0
            ? { warnings, skipped: { unreadableDirs, unreadableFiles: totalUnreadableFiles, skippedLargeFiles } }
            : {}),
        };
        return okResult(JSON.stringify(payload), payload);
      },
    },
  ];
}
