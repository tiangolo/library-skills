import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Skill } from "./scanner.js";

export const UNIVERSAL_SKILLS_DIR = ".agents/skills";
export const CONAN_PROVENANCE_PATH = ".agents/.library-skills-conan.json";
export const CLAUDE_SKILLS_DIR = ".claude/skills";
export const TOOL_SKILL_NAME = "library-skills";
export const TOOL_SKILL_MARKER = ".library-skills.json";
export const TOOL_SKILL_KIND = "tool-skill";

export interface InstallTarget {
  name: string;
  path: string;
}

export interface InstalledSkill {
  name: string;
  type: "symlink" | "directory";
  path: string;
  target: string | null;
  hasSkillMd: boolean;
}

export interface ToolSkillStatus {
  target: InstallTarget;
  path: string;
  status:
    | "tool skill: missing"
    | "tool skill: up to date"
    | "tool skill: stale"
    | "tool skill: invalid marker"
    | "tool skill: blocked by hand-authored directory";
}

export class InstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstallError";
  }
}

export class ToolSkillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolSkillError";
  }
}

export function getTargetDirs(
  projectRoot: string,
  options: { includeClaude?: boolean } = {},
): InstallTarget[] {
  const targets: InstallTarget[] = [
    { name: "universal", path: join(projectRoot, UNIVERSAL_SKILLS_DIR) },
  ];
  if (options.includeClaude) {
    targets.push({
      name: "claude-compatible",
      path: join(projectRoot, CLAUDE_SKILLS_DIR),
    });
  }
  return targets;
}

export function getAllTargetDirs(projectRoot: string): InstallTarget[] {
  return getTargetDirs(projectRoot, { includeClaude: true });
}

export function getDefaultInstallTargetDirs(projectRoot: string): InstallTarget[] {
  const [universal, claude] = getAllTargetDirs(projectRoot);

  const selected: InstallTarget[] = [];
  if (existsSync(join(projectRoot, ".agents"))) {
    selected.push(universal);
  }
  if (existsSync(join(projectRoot, ".claude"))) {
    selected.push(claude);
  }

  return selected.length > 0 ? selected : [universal];
}

export function getExistingTargetDirs(
  projectRoot: string,
  options: { includeClaude?: boolean } = {},
): InstallTarget[] {
  if (options.includeClaude) {
    return getTargetDirs(projectRoot, { includeClaude: true });
  }
  return getAllTargetDirs(projectRoot).filter((target) => isDirectory(target.path));
}

export function installSkill(
  skill: Skill,
  targetDir: string,
  options: { copy?: boolean } = {},
): string {
  const dest = join(targetDir, skill.name);
  const source = resolve(skill.skillDir);

  if (existsSync(dest) || isSymlink(dest)) {
    if (isSymlink(dest)) {
      unlinkSync(dest);
    } else if (lstatSync(dest).isFile()) {
      throw new InstallError(`Cannot overwrite non-symlink file: ${dest}`);
    } else if (lstatSync(dest).isDirectory()) {
      throw new InstallError(`Cannot overwrite non-symlink directory: ${dest}`);
    }
  }

  mkdirSync(dirname(dest), { recursive: true });

  if (options.copy) {
    cpSync(source, dest, { recursive: true });
  } else {
    try {
      symlinkSync(getSymlinkTarget({ source, dest }), dest, "dir");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new InstallError(
        `Could not create symlink: ${message}. Use --copy if your system does not support symlinks.`,
      );
    }
  }

  return dest;
}

export function uninstallSkill(skillName: string, targetDir: string): boolean {
  const dest = join(targetDir, skillName);
  if (isSymlink(dest)) {
    unlinkSync(dest);
    return true;
  }
  return false;
}

export type ConanProvenance = Record<string, string>;

export function conanLinkKey(projectRoot: string, linkPath: string): string {
  return relative(resolve(projectRoot), resolve(linkPath)).split(sep).join("/");
}

export function readConanProvenance(projectRoot: string): ConanProvenance {
  const path = join(projectRoot, CONAN_PROVENANCE_PATH);
  if (!existsSync(path)) {
    return {};
  }
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    throw new InstallError(`Could not read Conan provenance file ${path}: ${String(error)}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new InstallError(`Conan provenance file must contain a JSON object: ${path}`);
  }
  for (const value of Object.values(data)) {
    if (typeof value !== "string") {
      throw new InstallError(`Conan provenance file has a non-string target: ${path}`);
    }
  }
  return data as ConanProvenance;
}

function writeConanProvenance(projectRoot: string, data: ConanProvenance): void {
  const path = join(projectRoot, CONAN_PROVENANCE_PATH);
  if (Object.keys(data).length === 0) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", "utf-8");
}

export function recordConanLinks(
  projectRoot: string,
  links: Array<{ linkPath: string; target: string }>,
): void {
  if (links.length === 0) {
    return;
  }
  const data = readConanProvenance(projectRoot);
  for (const { linkPath, target } of links) {
    data[conanLinkKey(projectRoot, linkPath)] = resolve(target);
  }
  writeConanProvenance(projectRoot, sortKeys(data));
}

export function forgetConanLinks(projectRoot: string, linkPaths: string[]): void {
  const data = readConanProvenance(projectRoot);
  let changed = false;
  for (const linkPath of linkPaths) {
    const key = conanLinkKey(projectRoot, linkPath);
    if (key in data) {
      delete data[key];
      changed = true;
    }
  }
  if (changed) {
    writeConanProvenance(projectRoot, data);
  }
}

function sortKeys(data: ConanProvenance): ConanProvenance {
  return Object.fromEntries(Object.keys(data).sort().map((key) => [key, data[key]]));
}

export function inspectToolSkill(targetDir: string, template: string): ToolSkillStatus {
  const target = targetForPath(targetDir);
  const dest = join(targetDir, TOOL_SKILL_NAME);
  const marker = join(dest, TOOL_SKILL_MARKER);
  const skillMd = join(dest, "SKILL.md");

  if (!existsSync(dest) && !isSymlink(dest)) {
    return { target, path: dest, status: "tool skill: missing" };
  }
  if (isSymlink(dest) || !isDirectory(dest)) {
    return {
      target,
      path: dest,
      status: "tool skill: blocked by hand-authored directory",
    };
  }
  if (!isManagedToolSkillMarker(marker)) {
    return {
      target,
      path: dest,
      status: existsSync(marker)
        ? "tool skill: invalid marker"
        : "tool skill: blocked by hand-authored directory",
    };
  }
  if (!existsSync(skillMd)) {
    return { target, path: dest, status: "tool skill: stale" };
  }
  const installed = readFileSync(skillMd, "utf-8");
  const status =
    installed.replaceAll("\r\n", "\n") === template.replaceAll("\r\n", "\n")
      ? "tool skill: up to date"
      : "tool skill: stale";
  return { target, path: dest, status };
}

export function installToolSkill({
  targetDir,
  template,
  version,
}: {
  targetDir: string;
  template: string;
  version: string;
}): string {
  const status = inspectToolSkill(targetDir, template);
  if (
    status.status === "tool skill: blocked by hand-authored directory" ||
    status.status === "tool skill: invalid marker"
  ) {
    throw new ToolSkillError(`Cannot overwrite ${status.status}: ${status.path}`);
  }

  const dest = join(targetDir, TOOL_SKILL_NAME);
  mkdirSync(dest, { recursive: true });
  const staged = mkdtempSync(join(dest, ".library-skills-"));
  try {
    writeFileSync(join(staged, "SKILL.md"), template, "utf-8");
    const marker = { kind: TOOL_SKILL_KIND, version };
    writeFileSync(join(staged, TOOL_SKILL_MARKER), JSON.stringify(marker, null, 2) + "\n", "utf-8");
    renameSync(join(staged, TOOL_SKILL_MARKER), join(dest, TOOL_SKILL_MARKER));
    renameSync(join(staged, "SKILL.md"), join(dest, "SKILL.md"));
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  return dest;
}

export function listInstalledSkills(targetDir: string): InstalledSkill[] {
  if (!isDirectory(targetDir)) {
    return [];
  }

  return readdirSync(targetDir)
    .sort()
    .flatMap((name) => {
      const path = join(targetDir, name);
      if (!isSymlink(path) && !isDirectory(path)) {
        return [];
      }

      const type = isSymlink(path) ? "symlink" : "directory";
      return [
        {
          name,
          type,
          path,
          target: type === "symlink" ? resolveSymlink(path) : null,
          hasSkillMd: existsSync(join(path, "SKILL.md")),
        } satisfies InstalledSkill,
      ];
    });
}

function targetForPath(targetDir: string): InstallTarget {
  return targetDir.endsWith(CLAUDE_SKILLS_DIR)
    ? { name: "claude-compatible", path: targetDir }
    : { name: "universal", path: targetDir };
}

function isManagedToolSkillMarker(marker: string): boolean {
  try {
    const data = JSON.parse(readFileSync(marker, "utf-8")) as { kind?: unknown };
    return data.kind === TOOL_SKILL_KIND;
  } catch {
    return false;
  }
}

function getSymlinkTarget({ source, dest }: { source: string; dest: string }): string {
  const relativeTarget = relative(dirname(resolve(dest)), source);
  return relativeTarget === "" ? source : relativeTarget;
}

function resolveSymlink(path: string): string | null {
  try {
    return resolve(dirname(path), readlinkSync(path));
  } catch {
    return null;
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export const testing = {
	getSymlinkTarget,
	isDirectory,
	isSymlink,
	resolveSymlink,
};
