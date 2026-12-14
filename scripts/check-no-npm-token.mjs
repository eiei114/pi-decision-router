import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const workflowsDir = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
const forbidden = [
  { label: "NPM_TOKEN", pattern: /NPM_TOKEN/iu },
  { label: "NODE_AUTH_TOKEN", pattern: /NODE_AUTH_TOKEN/iu },
];

const workflowFiles = readdirSync(workflowsDir)
  .filter((entry) => entry.endsWith(".yml") || entry.endsWith(".yaml"))
  .sort();

const findings = [];
for (const entry of workflowFiles) {
  const lines = readFileSync(join(workflowsDir, entry), "utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const { label, pattern } of forbidden) {
      if (pattern.test(line)) findings.push(`${entry}:${index + 1} references ${label}`);
    }
  });
}

if (findings.length > 0) {
  for (const finding of findings) {
    console.error(`publish:guard fail: ${finding}. Publishing uses npm Trusted Publishing (OIDC), not a long-lived token.`);
  }
  process.exitCode = 1;
} else {
  console.log(`publish:guard ok: ${workflowFiles.length} workflow file(s) reference no npm token`);
}
