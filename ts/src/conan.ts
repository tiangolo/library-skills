import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

function run(project: string, ...args: string[]): string {
  const result = spawnSync("conan", args, {
    cwd: project, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new Error(`Cannot run Conan 2: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`Conan failed: ${result.stderr.trim() || result.stdout.trim()}`);
  }
  return result.stdout.trim();
}

interface GraphNode {
  ref: string;
  name?: string;
  version?: string;
  user?: string;
  channel?: string;
  dependencies: Record<string, { direct: boolean }>;
  python_requires?: Record<string, unknown> | null;
}

function directHelpers(recipe: string, refs: string[]): string[] {
  // Conan flattens nested python_requires without recording direct edges.
  if (refs.length < 2) return refs;
  const declaration = /^[ \t]+python_requires\s*=\s*(\[[^\]]*\]|\([^)]*\)|[^\r\n]+)/m
    .exec(readFileSync(recipe, "utf8"))?.[1];
  if (declaration) {
    const literals = declaration.replace(/#[^\r\n]*/g, "");
    const names = new Set(Array.from(literals.matchAll(/["']([^/"']+)\/[^"']*["']/g), m => m[1]));
    const direct = refs.filter(ref => names.has(ref.split("/")[0]));
    if (names.size && direct.length === names.size &&
        !literals.replace(/["'][^"']*["']/g, "").match(/[^\s,()[\]]/)) return direct;
  }
  throw new Error("Cannot determine direct python_requires; use --all");
}

export function discover(
  project: string,
  { rootRef, args, includeAll }: { rootRef?: string; args: string[]; includeAll: boolean },
): Array<[string, string]> {
  const recipe = join(project, "conanfile.py");
  const hasRecipe = statSync(recipe, { throwIfNoEntry: false })?.isFile();
  if (!hasRecipe && !statSync(join(project, "conanfile.txt"), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`No conanfile.py or conanfile.txt in ${project}`);
  }
  if (!run(project, "--version").startsWith("Conan version 2.")) {
    throw new Error("Conan 2 is required");
  }
  const { graph } = JSON.parse(run(project, "graph", "info", ".", "--no-remote", "--format=json", ...args));
  if (graph.error) throw new Error(`Conan graph error: ${JSON.stringify(graph.error)}`);
  const nodes: Record<string, GraphNode> = graph.nodes;
  const [rootId] = Object.keys(graph.root);
  const root = nodes[rootId];
  const refs = new Set<string>();
  if (rootRef !== undefined) {
    const match = /^([^/@#:]+)\/([^/@#:]+)(?:@([^/@#:]+)\/([^/@#:]+))?#[a-fA-F0-9]+$/.exec(rootRef);
    if (!hasRecipe || !match) {
      throw new Error("Expected a conanfile.py and name/version[@user/channel]#revision for --conan-root-ref");
    }
    (["name", "version", "user", "channel"] as const).forEach((key, i) => {
      if (root[key] && root[key] !== match[i + 1]) {
        throw new Error(`--conan-root-ref does not match project ${key}`);
      }
    });
    refs.add(rootRef);
  } else if (hasRecipe) {
    console.error("Skipping Conan root export; specify --conan-root-ref to include it.");
  }
  const helpers = Object.keys(root.python_requires ?? {});
  for (const ref of includeAll ? helpers : directHelpers(recipe, helpers)) refs.add(ref);
  const selected = includeAll ? Object.keys(nodes) :
    Object.keys(root.dependencies).filter(id => root.dependencies[id].direct);
  for (const id of selected) {
    if (id === rootId) continue;
    refs.add(nodes[id].ref);
    if (includeAll) {
      for (const ref of Object.keys(nodes[id].python_requires ?? {})) refs.add(ref);
    }
  }
  return [...refs].sort().map(ref => {
    if (!/#[a-fA-F0-9]+$/.test(ref)) throw new Error(`Missing Conan recipe revision for ${ref}`);
    const path = run(project, "cache", "path", ref);
    if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Missing Conan export for ${ref}: ${path}`);
    }
    return [ref, path];
  });
}
