import os from "node:os";
import path from "node:path";

export const TOOL_CATALOG = Object.freeze([
  {
    id: "agents",
    label: "Agents",
    skillRel: [".agents", "skills"],
    parentRel: [".agents"],
    isPrimaryDefault: true,
    meshTarget: false,
  },
  {
    id: "antigravity",
    label: "Antigravity",
    engine: "antigravity",
    skillRel: [".gemini", "antigravity", "skills"],
    parentRel: [".gemini", "antigravity"],
    meshTarget: true,
  },
  {
    id: "codex",
    label: "Codex",
    engine: "codex",
    skillRel: [".codex", "skills"],
    parentRel: [".codex"],
    meshTarget: true,
  },
  {
    id: "claude",
    label: "Claude Code",
    engine: "claude",
    skillRel: [".claude", "skills"],
    parentRel: [".claude"],
    meshTarget: true,
  },
  {
    id: "cursor",
    label: "Cursor",
    skillRel: [".cursor", "skills"],
    parentRel: [".cursor"],
    meshTarget: true,
  },
  {
    id: "gemini-config",
    label: "Gemini",
    engine: "gemini",
    skillRel: [".gemini", "config", "skills"],
    parentRel: [".gemini"],
    meshTarget: true,
  },
  {
    id: "dsh",
    label: "DSH",
    engine: "dsh",
    skillRel: [".dsh", "skills"],
    parentRel: [".dsh"],
    meshTarget: true,
  },
  {
    id: "workbuddy",
    label: "WorkBuddy",
    engine: "workbuddy",
    skillRel: [".workbuddy", "skills"],
    parentRel: [".workbuddy"],
    meshTarget: true,
  },
  {
    id: "zcode",
    label: "ZCode",
    engine: "zcode",
    skillRel: [".zcode", "skills"],
    parentRel: [".zcode"],
    meshTarget: true,
  },
  {
    id: "windsurf",
    label: "Windsurf",
    skillRel: [".codeium", "windsurf", "skills"],
    parentRel: [".codeium", "windsurf"],
    meshTarget: true,
  },
  {
    id: "opencode",
    label: "OpenCode",
    engine: "opencode",
    skillRel: [".config", "opencode", "skills"],
    parentRel: [".config", "opencode"],
    meshTarget: true,
  },
  {
    id: "droid",
    label: "Droid",
    engine: "droid",
    skillRel: [".factory", "skills"],
    parentRel: [".factory"],
    // Droid natively scans ~/.agents/skills (the mesh primary) in addition to
    // ~/.factory/skills, so linking here would register every managed skill twice.
    meshTarget: false,
  },
]);

export function resolveCatalogSkillDir(entry, homedir = os.homedir()) {
  return path.join(homedir, ...entry.skillRel);
}

export function resolveCatalogParentDir(entry, homedir = os.homedir()) {
  return path.join(homedir, ...entry.parentRel);
}

export function getMeshTargetMap(homedir = os.homedir()) {
  const map = new Map();
  for (const entry of TOOL_CATALOG) {
    if (entry.meshTarget) {
      map.set(entry.id, resolveCatalogSkillDir(entry, homedir));
    }
  }
  return map;
}
