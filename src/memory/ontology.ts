import { compileMemoryOntology } from "@future-agi/omega-memory/ontology";
import type { MemoryOntology } from "@future-agi/omega-memory/ontology";

/**
 * Custom Nightshift Gatekeeper ontology compiled once at boot.
 * Types SonarQube rules, source files, issues, fix outcomes, and PRs.
 */
export function buildNightshiftOntology(): MemoryOntology {
  return compileMemoryOntology({
    id: "nightshift-gatekeeper",
    version: "1.0.0",
    entityTypes: [
      {
        id: "sonar_rule",
        label: "SonarQube Rule",
        description: "A static analysis rule identifier such as typescript:S1854 or S2259.",
        patterns: ["^(typescript|javascript|ts|js):S\\d+$", "^S\\d{3,5}$"],
        cues: ["rule", "sonarqube", "violation", "smell"],
      },
      {
        id: "source_file",
        label: "Source File",
        description: "A TypeScript or JavaScript source or test file path.",
        surfaceKinds: ["path"],
        patterns: ["\\.(ts|tsx|js|mjs|cjs)$"],
        cues: ["file", "module", "path"],
      },
      {
        id: "issue_key",
        label: "Issue Key",
        description: "A SonarQube or local static issue key.",
        patterns: ["^(AZ-[A-Za-z0-9_-]+|[A-Za-z0-9]{2,}-[A-Za-z0-9_-]+)$"],
        cues: ["issue", "key"],
      },
      {
        id: "outcome",
        label: "Fix Outcome",
        description: "The verification verdict of an attempted fix.",
        patterns: ["^(FIXED|FAILED|SKIPPED|NEEDS_HUMAN)$"],
        cues: ["outcome", "verdict", "gate"],
      },
      {
        id: "pull_request",
        label: "Pull Request",
        description: "A GitHub pull request opened by Chronicler.",
        patterns: ["^#\\d+$"],
        cues: ["pr", "pull request", "merged"],
      },
    ],
    relationTypes: [
      {
        id: "violates",
        label: "Violates Rule",
        description: "A source file has an issue violating a SonarQube rule.",
        domain: ["source_file", "issue_key"],
        range: ["sonar_rule"],
      },
      {
        id: "targets_file",
        label: "Targets File",
        description: "An issue or fix targets a specific source file.",
        domain: ["issue_key"],
        range: ["source_file"],
      },
      {
        id: "resolved_with",
        label: "Resolved With",
        description: "An issue or file reached a verification outcome.",
        domain: ["issue_key", "source_file"],
        range: ["outcome", "pull_request"],
      },
      {
        id: "co_occurs_with",
        label: "Co-occurs With",
        description: "Fallback associative link between entities named in the same fix card.",
        domain: ["*"],
        range: ["*"],
        symmetric: true,
      },
    ],
  });
}
