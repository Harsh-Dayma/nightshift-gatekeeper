import fs from "node:fs";
import path from "node:path";

export interface CodeGraph {
  files: string[];
  /** file -> files it imports */
  imports: Record<string, string[]>;
  /** file -> files that import it (dependents) */
  dependents: Record<string, string[]>;
  /** file -> test files that reference it */
  testsByFile: Record<string, string[]>;
}

function walkFiles(dir: string, rootDir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, rootDir, out);
    } else if (/\.(ts|js|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(path.relative(rootDir, full).replace(/\\/g, "/"));
    }
  }
  return out;
}

function resolveRelativeImport(fromFile: string, spec: string, allFiles: Set<string>): string | null {
  if (!spec.startsWith(".")) return null;
  const baseDir = path.posix.dirname(fromFile);
  const raw = path.posix.normalize(path.posix.join(baseDir, spec));
  const stripped = raw.replace(/\.(js|mjs|cjs|ts)$/, "");
  const candidates = [
    raw,
    `${stripped}.ts`,
    `${stripped}.js`,
    `${stripped}/index.ts`,
    `${stripped}/index.js`,
  ];
  for (const c of candidates) {
    if (allFiles.has(c)) return c;
  }
  return null;
}

/**
 * Deterministic TypeScript/JavaScript import & test dependency graph.
 * Powers Scout's blast-radius ranking and Verifier's test mapping.
 */
export function buildCodeGraph(targetRepoDir: string): CodeGraph {
  const files = walkFiles(targetRepoDir, targetRepoDir);
  const fileSet = new Set(files);
  const imports: Record<string, string[]> = {};
  const dependents: Record<string, string[]> = {};
  const testsByFile: Record<string, string[]> = {};

  for (const f of files) {
    imports[f] = [];
    dependents[f] = [];
    testsByFile[f] = [];
  }

  const fromImportRe = /\bfrom\s+['"]([^'"\n]+)['"]/g;
  const callImportRe = /\b(?:import|require)\(\s*['"]([^'"\n]+)['"]/g;

  for (const f of files) {
    const full = path.join(targetRepoDir, f);
    let content = "";
    try {
      content = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }

    const isTest =
      f.startsWith("test/") ||
      f.startsWith("tests/") ||
      f.includes("/test/") ||
      f.includes("/tests/") ||
      /\.(test|spec)\.(ts|js|mjs)$/.test(f);

    const specifiers: string[] = [];
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trimStart();
      if (trimmed.startsWith("import") || trimmed.startsWith("export")) {
        fromImportRe.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = fromImportRe.exec(line)) !== null) {
          specifiers.push(m[1]);
        }
      }
      callImportRe.lastIndex = 0;
      let cm: RegExpExecArray | null;
      while ((cm = callImportRe.exec(line)) !== null) {
        specifiers.push(cm[1]);
      }
    }

    for (const spec of specifiers) {
      const resolved = resolveRelativeImport(f, spec, fileSet);
      if (!resolved) continue;
      if (!imports[f].includes(resolved)) imports[f].push(resolved);
      if (!dependents[resolved].includes(f)) dependents[resolved].push(f);
      if (isTest && !testsByFile[resolved].includes(f)) {
        testsByFile[resolved].push(f);
      }
    }
  }

  return { files, imports, dependents, testsByFile };
}

export function getBlastRadius(graph: CodeGraph, file: string): number {
  const visited = new Set<string>();
  const queue = [file];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const dep of graph.dependents[cur] || []) {
      if (!visited.has(dep) && dep !== file) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }
  return visited.size;
}

export function getTestsForFile(graph: CodeGraph, file: string): string[] {
  return graph.testsByFile[file] || [];
}
