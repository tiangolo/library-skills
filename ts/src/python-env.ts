import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { findNodeWorkspace, findUvWorkspace } from "./workspace.js";

export function findProjectRoot(cwd: string): string | null {
  const workspace = findUvWorkspace(cwd);
  if (workspace !== null) {
    return workspace.root;
  }
  const nodeWorkspace = findNodeWorkspace(cwd);
  if (nodeWorkspace !== null) {
    return nodeWorkspace.root;
  }
  for (const directory of ancestors(cwd)) {
    if (
        isFile(join(directory, "pyproject.toml")) ||
        isFile(join(directory, "uv.lock")) ||
        venvFromDotVenv(directory) !== null ||
        isFile(join(directory, "package.json")) ||
        isDirectory(join(directory, "node_modules"))
    ) {
      return directory;
    }
  }
  return null;
}

export function findVenv(cwd = process.cwd(), warnings?: string[]): string | null {
  const workspace = findUvWorkspace(cwd);
  const projectRoot = findProjectRoot(cwd) ?? cwd;

  const uvProjectEnvironment = process.env["UV_PROJECT_ENVIRONMENT"];
  if (uvProjectEnvironment) {
    const path = isAbsolute(uvProjectEnvironment)
      ? uvProjectEnvironment
      : join(projectRoot, uvProjectEnvironment);
    if (isVenvDir(path)) {
      return path;
    }
  }

  if (workspace !== null) {
    return venvFromDotVenv(workspace.root, warnings);
  }

  // Prefer an active project environment, excluding isolated tools like uvx.
  const virtualEnv = process.env["VIRTUAL_ENV"];
  if (virtualEnv && isVenvDir(virtualEnv) && isRelativeTo(virtualEnv, projectRoot)) {
    return virtualEnv;
  }

  for (const directory of ancestors(cwd)) {
    const venv = venvFromDotVenv(directory, warnings);
    if (venv !== null) {
      return venv;
    }
  }

  const condaPrefix = process.env["CONDA_PREFIX"];
  if (condaPrefix && isDirectory(condaPrefix)) {
    return condaPrefix;
  }

  return null;
}

export function getSitePackagesDir(venvPath: string): string | null {
  const windowsSitePackages = join(venvPath, "Lib", "site-packages");
  if (isDirectory(windowsSitePackages)) {
    return windowsSitePackages;
  }

  for (const libName of ["lib", "lib64"]) {
    const libDir = join(venvPath, libName);
    if (!isDirectory(libDir)) {
      continue;
    }

    for (const child of readdirSync(libDir).sort().reverse()) {
      const sitePackages = join(libDir, child, "site-packages");
      if (child.startsWith("python") && isDirectory(sitePackages)) {
        return sitePackages;
      }
    }
  }

  return null;
}

export const getSitePackages = getSitePackagesDir;

export function findNodeModules(cwd = process.cwd()): string | null {
  for (const directory of ancestors(cwd)) {
    const nodeModules = join(directory, "node_modules");
    if (isDirectory(nodeModules)) {
      return nodeModules;
    }
  }
  return null;
}

function isVenvDir(directory: string): boolean {
  return isFile(join(directory, "pyvenv.cfg"));
}

function venvFromDotVenv(projectRoot: string, warnings?: string[]): string | null {
  const dotVenv = join(projectRoot, ".venv");
  let venv: string | null;
  if (isDirectory(dotVenv)) {
    venv = dotVenv;
  } else if (isFile(dotVenv)) {
    venv = readVenvRedirectFile(dotVenv);
  } else {
    return null;
  }
  if (venv !== null && isVenvDir(venv)) {
    return venv;
  }
  warnings?.push(`${dotVenv}: expected a virtual environment or a single UTF-8 path to one`);
  return null;
}

function readVenvRedirectFile(path: string): string | null {
  try {
    // Keep the BOM in the decoded text so we can reject it per PEP 832.
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const content = decoder.decode(readFileSync(path));
    const match = /^([^\r\n\0]+)(?:\r?\n)?$/.exec(content);
    if (!match || content.startsWith("\ufeff")) {
      return null;
    }
    return resolve(dirname(realpathSync(path)), match[1]);
  } catch {
    return null;
  }
}

function ancestors(start: string): string[] {
  const result: string[] = [];
  let directory = resolve(start);
  while (true) {
    result.push(directory);
    const parent = dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }
  return result;
}

function isRelativeTo(path: string, parent: string): boolean {
  const normalizedPath = resolve(path);
  const normalizedParent = resolve(parent);
  return (
    normalizedPath === normalizedParent ||
    normalizedPath.startsWith(`${normalizedParent}${sep}`)
  );
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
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
