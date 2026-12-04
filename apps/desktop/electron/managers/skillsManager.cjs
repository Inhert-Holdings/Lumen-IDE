const fs = require("node:fs");
const path = require("node:path");

function createSkillsManager(deps) {
  const { audit, getUserDataPath, sourceRoots = [] } = deps;
  const cache = {
    catalog: null,
    refreshedAt: ""
  };

  function normalizeText(value) {
    return String(value || "").trim();
  }

  function readText(filePath) {
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch {
      return "";
    }
  }

  function parseFrontmatter(raw) {
    const text = String(raw || "").replace(/^\uFEFF/, "");
    const lines = text.split(/\r?\n/);
    if (lines[0]?.trim() !== "---") {
      return { frontmatter: {}, body: text };
    }

    let endIndex = -1;
    for (let index = 1; index < lines.length; index += 1) {
      if (lines[index].trim() === "---") {
        endIndex = index;
        break;
      }
    }

    if (endIndex < 0) {
      return { frontmatter: {}, body: text };
    }

    const frontmatter = {};
    for (const line of lines.slice(1, endIndex)) {
      const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!match) continue;
      const key = match[1].trim();
      const value = match[2].trim().replace(/^['"]|['"]$/g, "");
      frontmatter[key] = value;
    }

    return {
      frontmatter,
      body: lines.slice(endIndex + 1).join("\n")
    };
  }

  function collectSkillFiles(rootPath) {
    const matches = [];

    function walk(currentPath) {
      let entries = [];
      try {
        entries = fs.readdirSync(currentPath, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist" || entry.name === "release") {
          continue;
        }
        const nextPath = path.join(currentPath, entry.name);
        if (entry.isDirectory()) {
          walk(nextPath);
        } else if (entry.isFile() && entry.name.toLowerCase() === "skill.md") {
          matches.push(nextPath);
        }
      }
    }

    walk(rootPath);
    return matches;
  }

  function extractLocalLinks(bodyText) {
    const links = [];
    let inFence = false;
    for (const line of String(bodyText || "").split(/\r?\n/)) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      for (const match of line.matchAll(/\]\((?!https?:\/\/|mailto:|#)([^)]+)\)/gi)) {
        const link = normalizeText(match[1]);
        if (link) links.push(link);
      }
    }
    return links;
  }

  function resolveSourceManifest(sourceRoot) {
    const root = path.resolve(sourceRoot);
    const baseName = path.basename(root);
    const installRoot = getUserDataPath(path.join("skills", baseName));
    return {
      id: baseName,
      label: baseName === "anthropic" ? "Anthropic Skills" : baseName === "openai" ? "OpenAI Skills" : baseName,
      sourceRoot: root,
      installRoot
    };
  }

  function syncSource(source) {
    if (!fs.existsSync(source.sourceRoot)) {
      return false;
    }

    try {
      fs.rmSync(source.installRoot, { recursive: true, force: true });
    } catch {
      // Ignore stale installs; the filtered copy below will overwrite what it can.
    }
    fs.mkdirSync(path.dirname(source.installRoot), { recursive: true });
    fs.cpSync(source.sourceRoot, source.installRoot, {
      recursive: true,
      force: true,
      dereference: true,
      filter: (srcPath) => !path.normalize(srcPath).split(path.sep).includes(".git")
    });
    return true;
  }

  function buildSkillRecord(source, skillPath) {
    const raw = readText(skillPath);
    const parsed = parseFrontmatter(raw);
    const relativePath = path.relative(source.installRoot, skillPath).replace(/\\/g, "/");
    const folderName = path.basename(path.dirname(skillPath));
    const name = normalizeText(parsed.frontmatter.name || folderName || path.basename(skillPath, path.extname(skillPath)));
    const description = normalizeText(parsed.frontmatter.description || "");
    const body = parsed.body.trimEnd();
    const localLinks = extractLocalLinks(body);
    const missingLinks = localLinks.filter((link) => {
      const normalized = link.replace(/[#?].*$/, "");
      if (!normalized || normalized.startsWith("/")) return false;
      const targetPath = path.resolve(path.dirname(skillPath), normalized);
      return !fs.existsSync(targetPath);
    });

    return {
      id: `${source.id}:${relativePath}`,
      sourceId: source.id,
      sourceLabel: source.label,
      sourceRoot: source.sourceRoot,
      installRoot: source.installRoot,
      name,
      description,
      path: skillPath,
      relativePath,
      frontmatter: parsed.frontmatter,
      body,
      bodyPreview: body.slice(0, 1200),
      localLinks,
      linkCount: localLinks.length,
      missingLinks,
      score: 0
    };
  }

  function toPublicSkillRecord(skill) {
    const { body: _body, ...publicSkill } = skill;
    return publicSkill;
  }

  function toPublicCatalog(catalog) {
    return {
      generatedAt: catalog.generatedAt,
      sources: catalog.sources,
      totalSkills: catalog.totalSkills,
      skills: catalog.skills.map((skill) => toPublicSkillRecord(skill))
    };
  }

  function refreshCatalog() {
    const sources = sourceRoots.map(resolveSourceManifest);
    const skills = [];

    for (const source of sources) {
      syncSource(source);
      const scanRoot = fs.existsSync(source.installRoot) ? source.installRoot : source.sourceRoot;
      if (!scanRoot || !fs.existsSync(scanRoot)) continue;
      for (const skillPath of collectSkillFiles(scanRoot)) {
        skills.push(buildSkillRecord(source, skillPath));
      }
    }

    const catalog = {
      generatedAt: new Date().toISOString(),
      sources: sources.map((source) => ({
        id: source.id,
        label: source.label,
        sourceRoot: source.sourceRoot,
        installRoot: source.installRoot,
        count: skills.filter((skill) => skill.sourceId === source.id).length
      })),
      totalSkills: skills.length,
      skills: skills.sort((a, b) => a.name.localeCompare(b.name) || a.relativePath.localeCompare(b.relativePath))
    };

    cache.catalog = catalog;
    cache.refreshedAt = catalog.generatedAt;
    audit("skills.refresh", {
      sources: catalog.sources.map((source) => source.id),
      totalSkills: catalog.totalSkills
    });
    return toPublicCatalog(catalog);
  }

  function getCatalog() {
    return cache.catalog ? toPublicCatalog(cache.catalog) : toPublicCatalog(refreshCatalog());
  }

  function scoreSkill(skill, query) {
    const normalized = normalizeText(query).toLowerCase();
    if (!normalized) return 0;
    const tokens = normalized.split(/[^a-z0-9]+/g).filter(Boolean);
    const searchable = `${skill.name}\n${skill.description}\n${skill.relativePath}\n${skill.bodyPreview}`.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (skill.name.toLowerCase() === token) score += 8;
      if (skill.relativePath.toLowerCase().includes(token)) score += 6;
      if (skill.description.toLowerCase().includes(token)) score += 5;
      if (searchable.includes(token)) score += 2;
    }

    if (/\b(frontend|ui|website|landing|webapp|browser|react|css|html)\b/.test(normalized) && /frontend|web|browser|react|ui/.test(searchable)) {
      score += 6;
    }
    if (/\b(test|verify|preview|playwright|browser)\b/.test(normalized) && /test|browser|playwright|preview/.test(searchable)) {
      score += 6;
    }
    if (/\b(doc|docs|documentation|write|spec)\b/.test(normalized) && /doc|docs|documentation|spec/.test(searchable)) {
      score += 6;
    }
    if (/\b(api|sdk|agent|model|mcp|llm)\b/.test(normalized) && /api|sdk|agent|model|mcp|llm/.test(searchable)) {
      score += 6;
    }
    if (/\b(pdf|ppt|xlsx|docx|slides|spreadsheet)\b/.test(normalized) && /pdf|ppt|xlsx|docx|slides|spreadsheet/.test(searchable)) {
      score += 6;
    }
    return score;
  }

  function recommend(payload = {}) {
    const catalog = cache.catalog || refreshCatalog();
    const query = normalizeText(payload.query || "");
    const limit = Math.max(1, Math.min(10, Number(payload.limit) || 3));
    const includeContent = payload.includeContent !== false;
    const maxContentChars = Math.max(1200, Math.min(24000, Number(payload.maxContentChars) || 6000));

    const ranked = catalog.skills
      .map((skill) => ({
        ...skill,
        score: scoreSkill(skill, query)
      }))
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      .filter((skill, index) => index < limit || skill.score > 0);

    const selected = ranked.slice(0, limit);
    const prompt = [
      `Installed skill catalogs: ${catalog.sources.map((source) => `${source.label} (${source.count})`).join(", ") || "none"}.`,
      query ? `Task query: ${query}` : "Task query: <not provided>.",
      selected.length
        ? "Relevant skills:"
        : "No strongly relevant skill matched. Use the installed catalog summaries below if they help.",
      ...selected.map((skill) => {
        const header = `- ${skill.name} [${skill.sourceLabel}] (${skill.relativePath})`;
        const description = skill.description ? `  Description: ${skill.description}` : "";
        const body = includeContent
          ? `  SKILL.md:\n${skill.body.slice(0, maxContentChars).trimEnd()}`
          : "";
        return [header, description, body].filter(Boolean).join("\n");
      }),
      "Guidance:",
      "- Use the most relevant skill(s) first.",
      "- If a skill has linked files, inspect them only when needed.",
      "- Keep the chosen skill instructions visible in the agent reasoning trail."
    ]
      .filter(Boolean)
      .join("\n");

    return {
      query,
      selected: selected.map((skill) => toPublicSkillRecord(skill)),
      prompt,
      catalog: {
        generatedAt: catalog.generatedAt,
        sources: catalog.sources,
        totalSkills: catalog.totalSkills
      }
    };
  }

  function smokeTest() {
    const catalog = cache.catalog || refreshCatalog();
    const failures = [];
    let checked = 0;
    let passed = 0;

    for (const skill of catalog.skills) {
      checked += 1;
      const reasons = [];
      if (!skill.name) reasons.push("missing frontmatter name");
      if (!skill.description) reasons.push("missing frontmatter description");
      if (!fs.existsSync(skill.path)) reasons.push("missing SKILL.md");
      for (const link of skill.missingLinks) {
        reasons.push(`missing linked file ${link}`);
      }
      if (reasons.length) {
        failures.push({ id: skill.id, path: skill.path, reason: reasons.join("; ") });
      } else {
        passed += 1;
      }
    }

    const result = {
      ok: failures.length === 0,
      checked,
      passed,
      failed: failures.length,
      failures,
      catalog: {
        generatedAt: catalog.generatedAt,
        sources: catalog.sources,
        totalSkills: catalog.totalSkills
      }
    };

    audit("skills.smoke_test", {
      checked,
      passed,
      failed: failures.length
    });

    return result;
  }

  // Refresh once at startup so the installed catalog is ready for the agent.
  refreshCatalog();

  return {
    getCatalog,
    refreshCatalog,
    recommend,
    smokeTest
  };
}

module.exports = { createSkillsManager };
