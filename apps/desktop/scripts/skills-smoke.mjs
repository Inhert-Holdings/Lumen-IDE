import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createSkillsManager } from "../electron/managers/skillsManager.cjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..", "..", "..");
const tempUserData = path.join(repoRoot, ".cache", "skills-smoke-userdata");

const manager = createSkillsManager({
  audit: () => {},
  getUserDataPath: (filename) => path.join(tempUserData, filename),
  sourceRoots: [
    path.join(repoRoot, ".cache", "skill-sources", "anthropic"),
    path.join(repoRoot, ".cache", "skill-sources", "openai")
  ]
});

const result = manager.smokeTest();
fs.mkdirSync(tempUserData, { recursive: true });
fs.writeFileSync(path.join(tempUserData, "skills-smoke.json"), JSON.stringify(result, null, 2), "utf8");

console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
