import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLocalSonarClient,
  localGateStatus,
  scanLocalStaticIssues,
} from "../sources/sonarqube.js";
import {
  commitAllSync,
  gitSync,
  initGitRepo,
  makeTempDir,
  makeTestConfig,
  writeFiles,
} from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("Local static scanner fallback", () => {
  it("produces stable content-addressed keys and drops exactly the fixed issue", () => {
    const dir = makeTempDir("ng-scan-");
    writeFiles(dir, {
      "src/a.ts": "export function isEmpty(v: string): boolean {\n  return v.length == 0;\n}\n",
      "src/b.ts": "export function slug(v: string): string {\n  return v.replace(/ /g, '-');\n}\n",
    });

    const first = scanLocalStaticIssues(dir, "nightshift-target");
    const second = scanLocalStaticIssues(dir, "nightshift-target");
    assert.deepEqual(
      first.map((i) => i.key),
      second.map((i) => i.key)
    );
    assert.deepEqual(
      first.map((i) => i.rule).sort(),
      ["typescript:S1440", "typescript:S7781"]
    );
    assert.equal(localGateStatus(first), "ERROR");

    // Fix only the loose equality; the other issue's key must stay identical.
    fs.writeFileSync(
      path.join(dir, "src/a.ts"),
      "export function isEmpty(v: string): boolean {\n  return v.length === 0;\n}\n",
      "utf8"
    );
    const after = scanLocalStaticIssues(dir, "nightshift-target");
    assert.equal(after.length, 1);
    assert.equal(after[0].rule, "typescript:S7781");
    const bKeyBefore = first.find((i) => i.rule === "typescript:S7781")!.key;
    assert.equal(after[0].key, bKeyBefore);
    assert.ok(!after.some((i) => i.key === first.find((i) => i.rule === "typescript:S1440")!.key));

    // Fix the last one → gate turns OK.
    fs.writeFileSync(
      path.join(dir, "src/b.ts"),
      "export function slug(v: string): string {\n  return v.replaceAll(' ', '-');\n}\n",
      "utf8"
    );
    assert.deepEqual(scanLocalStaticIssues(dir, "nightshift-target"), []);
    assert.equal(localGateStatus([]), "OK");
  });

  it("finds the seeded tech-debt backlog in nightshift-target (if present)", (t) => {
    const targetDir = path.resolve(__dirname, "../../../nightshift-target");
    if (!fs.existsSync(path.join(targetDir, "src"))) {
      t.skip("nightshift-target sibling repo not present");
      return;
    }
    const issues = scanLocalStaticIssues(targetDir, "nightshift-target");
    assert.equal(new Set(issues.map((i) => i.key)).size, issues.length, "keys must be unique");
    assert.ok(issues.length >= 15, `expected >= 15 seeded issues, found ${issues.length}`);
    const risky = issues.filter(
      (i) =>
        i.type === "VULNERABILITY" ||
        i.type === "SECURITY_HOTSPOT" ||
        /(^|\/)(auth|session|config)\./.test(i.file)
    );
    assert.ok(risky.length >= 3, `expected >= 3 risky issues, found ${risky.length}`);
    assert.equal(localGateStatus(issues), "ERROR");
    const rules = new Set(issues.map((i) => i.rule));
    for (const rule of [
      "typescript:S1440",
      "typescript:S7781",
      "typescript:S3358",
      "typescript:S4624",
      "typescript:S2486",
      "typescript:S1192",
      "typescript:S1128",
      "typescript:S3504",
      "typescript:S3923",
      "typescript:S1481",
      "javascript:S2228",
      "typescript:S1135",
      "typescript:S2068",
      "typescript:S2245",
      "typescript:S5852",
    ]) {
      assert.ok(rules.has(rule), `scanner should detect ${rule}`);
    }
  });

  it("judges branches like Clean-as-You-Code: OK when no NEW issues vs base, ERROR when one is added", async () => {
    const root = makeTempDir("ng-branch-");
    const target = path.join(root, "target");
    fs.mkdirSync(target, { recursive: true });
    writeFiles(target, {
      "src/a.ts": "export function isEmpty(v: string): boolean {\n  return v.length == 0;\n}\n",
      "src/b.ts": "export function slug(v: string): string {\n  return v.replace(/ /g, '-');\n}\n",
    });
    initGitRepo(target);
    commitAllSync(target, "chore: seeded");

    const cfg = makeTestConfig(root, target);
    const sonar = createLocalSonarClient(cfg);
    const baseIssues = await sonar.listIssues();
    assert.equal(baseIssues.length, 2);
    assert.equal(await sonar.getQualityGateStatus(), "ERROR");

    // Branch fixes one of the two pre-existing issues and adds nothing new.
    gitSync(target, ["checkout", "-b", "nightshift/a"]);
    fs.writeFileSync(
      path.join(target, "src/a.ts"),
      "export function isEmpty(v: string): boolean {\n  return v.length === 0;\n}\n",
      "utf8"
    );
    const aIssue = baseIssues.find((i) => i.rule === "typescript:S1440")!;
    const otherIssue = baseIssues.find((i) => i.rule === "typescript:S7781")!;
    assert.equal(await sonar.getIssue(aIssue.key), null, "fixed issue key is gone");
    assert.ok(await sonar.getIssue(otherIssue.key), "untouched sibling issue still exists");
    assert.equal(await sonar.getQualityGateStatus({ branch: "nightshift/a" }), "OK");
    const scan = await sonar.runAnalysis({ branch: "nightshift/a" });
    assert.equal(scan.ok, true);
    assert.match(scan.summary, /branch gate OK/);

    // Introducing a brand-new issue on the branch turns its gate ERROR.
    fs.appendFileSync(path.join(target, "src/a.ts"), 'console.log("debug");\n', "utf8");
    assert.equal(await sonar.getQualityGateStatus({ branch: "nightshift/a" }), "ERROR");

    // Back on main the base gate is still RED (seeded debt is still there).
    commitAllSync(target, "wip");
    gitSync(target, ["checkout", "main"]);
    assert.equal(await sonar.getQualityGateStatus(), "ERROR");
  });
});
