#!/usr/bin/env node
"use strict";

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

const CLAUDE_DIR = path.join(os.homedir(), ".claude");

// ANSI color helpers
const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
  magenta: "\x1b[35m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
  blue: "\x1b[34m",
};

// ====== Helper functions ======

function getContextColor(pct) {
  if (pct < 50) return c.green;
  if (pct < 80) return c.yellow;
  return c.red;
}

function getUsageColor(ratio) {
  if (ratio >= 1.0) return c.green;
  if (ratio >= 0.75) return c.yellow;
  return c.red;
}

function formatTokens(tokens) {
  if (tokens >= 1000000) return (tokens / 1000000).toFixed(1) + "M";
  if (tokens >= 1000) return (tokens / 1000).toFixed(0) + "K";
  return String(tokens);
}

function makeBar(pct, width) {
  const filled = Math.round((pct / 100) * width);
  const empty = width - filled;
  return "\u2588".repeat(filled) + "\u2591".repeat(empty);
}

function compareSemver(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

// ====== Workspace / repo discovery ======

function resolveWorkspaceName(cwd) {
  const env = process.env.CODER_WORKSPACE_NAME || process.env.WORKSPACE_NAME;
  if (env) return env;
  if (!cwd) return "";
  const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] || "";
}

function isGitRepo(dir) {
  try {
    return fs.existsSync(path.join(dir, ".git"));
  } catch {
    return false;
  }
}

function discoverRepos(cwd) {
  if (!cwd) return [];
  if (isGitRepo(cwd)) {
    return [{ name: path.basename(cwd), path: cwd, isCwd: true }];
  }
  try {
    const entries = fs.readdirSync(cwd, { withFileTypes: true });
    const repos = [];
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const p = path.join(cwd, e.name);
      if (isGitRepo(p)) repos.push({ name: e.name, path: p, isCwd: false });
      if (repos.length >= 5) break;
    }
    repos.sort((a, b) => a.name.localeCompare(b.name));
    return repos;
  } catch {
    return [];
  }
}

// ====== Git functions ======

function getGitBranch(cwd) {
  try {
    const r = spawnSync("git", ["branch", "--show-current"], {
      cwd: cwd || undefined,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return r.status === 0 ? r.stdout.trim() : "";
  } catch {
    return "";
  }
}

function getGitStatus(cwd) {
  try {
    const r = spawnSync("git", ["status", "--porcelain"], {
      cwd: cwd || undefined,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (r.status !== 0) return null;

    let staged = 0, modified = 0, deleted = 0, renamed = 0, untracked = 0, conflicted = 0;
    for (const line of r.stdout.split("\n")) {
      if (line.length < 2) continue;
      const x = line[0], y = line[1];
      if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
        conflicted++;
      } else {
        if ("MARC".includes(x)) staged++;
        if (x === "R") renamed++;
        if (x === "D") deleted++;
        if (y === "M") modified++;
        if (y === "D") deleted++;
        if (x === "?" && y === "?") untracked++;
      }
    }

    // Stash count
    let stashed = 0;
    try {
      const sr = spawnSync("git", ["stash", "list"], {
        cwd: cwd || undefined,
        encoding: "utf8",
        timeout: 2000,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (sr.status === 0 && sr.stdout.trim()) {
        stashed = sr.stdout.trim().split("\n").length;
      }
    } catch {}

    // Ahead/behind
    let ahead = 0, behind = 0;
    try {
      const ab = spawnSync("git", ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"], {
        cwd: cwd || undefined,
        encoding: "utf8",
        timeout: 2000,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (ab.status === 0) {
        const parts = ab.stdout.trim().split(/\s+/);
        if (parts.length === 2) {
          behind = parseInt(parts[0], 10) || 0;
          ahead = parseInt(parts[1], 10) || 0;
        }
      }
    } catch {}

    return { staged, modified, deleted, renamed, untracked, conflicted, stashed, ahead, behind };
  } catch {
    return null;
  }
}

// ====== Rate limits ======

function fetchUsageData() {
  const cachePath = path.join(CLAUDE_DIR, "usage-cache.json");
  const CACHE_DURATION = 300; // 5 minutes

  // Check cache
  try {
    if (fs.existsSync(cachePath)) {
      const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      const age = Date.now() / 1000 - (cache.timestamp || 0);
      if (age < CACHE_DURATION && cache.data) {
        return cache.data;
      }
    }
  } catch {}

  // Read OAuth token
  const credPath = path.join(CLAUDE_DIR, ".credentials.json");
  let token;
  try {
    const creds = JSON.parse(fs.readFileSync(credPath, "utf8"));
    const oauth = creds.claudeAiOauth || creds;
    token = oauth.accessToken || oauth.access_token || oauth.token;
    if (!token) return null;
  } catch {
    return null;
  }

  // Fetch usage from API
  try {
    const r = spawnSync("curl", [
      "-s",
      "-H", "Authorization: Bearer " + token,
      "-H", "anthropic-beta: oauth-2025-04-20",
      "https://api.anthropic.com/api/oauth/usage"
    ], {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (r.status !== 0) return null;
    const data = JSON.parse(r.stdout);

    // Cache result
    try {
      fs.writeFileSync(cachePath, JSON.stringify({ timestamp: Date.now() / 1000, data }));
    } catch {}

    return data;
  } catch {
    return null;
  }
}

function formatUsage(usageData, apiKey, windowHours, isWeekly) {
  const limit = usageData[apiKey];
  if (!limit) return null;

  const utilizationPct = limit.utilization || 0;
  const resetsAt = limit.resets_at;
  if (!resetsAt) return null;

  const resetDt = new Date(resetsAt);
  if (isNaN(resetDt.getTime())) return null;

  const now = new Date();
  const usedPct = Math.max(0, Math.round(utilizationPct));

  // Format reset time
  const resetLabel = isWeekly
    ? resetDt.toLocaleDateString("sk-SK", { weekday: "short" }) + " " +
      resetDt.toLocaleTimeString("sk-SK", { hour: "2-digit", minute: "2-digit" })
    : resetDt.toLocaleTimeString("sk-SK", { hour: "2-digit", minute: "2-digit" });

  // Forward-looking ratio
  const windowSeconds = windowHours * 3600;
  const windowStart = resetDt.getTime() / 1000 - windowSeconds;
  const elapsedSeconds = now.getTime() / 1000 - windowStart;
  const timeElapsedPct = Math.max(0, Math.min(100, (elapsedSeconds / windowSeconds) * 100));
  const remainingBudgetPct = Math.max(0, 100 - utilizationPct);
  const remainingTimePct = Math.max(0, 100 - timeElapsedPct);

  let ratio;
  if (remainingTimePct > 0.1) {
    ratio = remainingBudgetPct / remainingTimePct;
  } else if (remainingBudgetPct > 0) {
    ratio = 2.0;
  } else {
    ratio = 1.0;
  }

  const clr = getUsageColor(ratio);
  const bar = makeBar(usedPct, 6);

  return { usedPct, resetLabel, color: clr, bar };
}

// ====== Account info ======

function getAccountEmail() {
  const cachePath = path.join(CLAUDE_DIR, "account-cache.json");
  const CACHE_DURATION = 3600; // 1 hodina

  // Skontroluj cache
  try {
    if (fs.existsSync(cachePath)) {
      const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      const age = Date.now() / 1000 - (cache.timestamp || 0);
      if (age < CACHE_DURATION && cache.email) {
        return cache;
      }
    }
  } catch {}

  // Získaj info cez claude auth status
  try {
    const r = spawnSync("claude", ["auth", "status"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["pipe", "pipe", "pipe"],
      shell: true,
    });
    // Výstup ide do stderr
    const output = (r.stderr || "") + (r.stdout || "");
    const data = JSON.parse(output);
    const result = {
      email: data.email || null,
      orgName: data.orgName || null,
      subscriptionType: data.subscriptionType || null,
    };

    // Ulož do cache
    try {
      fs.writeFileSync(cachePath, JSON.stringify({ timestamp: Date.now() / 1000, ...result }));
    } catch {}

    return result;
  } catch {
    return null;
  }
}

// ====== Update check ======

function checkForUpdate() {
  const cachePath = path.join(CLAUDE_DIR, "update-cache.json");
  const CACHE_DURATION = 3600; // 1 hour

  // Check cache
  try {
    if (fs.existsSync(cachePath)) {
      const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      const age = Date.now() / 1000 - (cache.timestamp || 0);
      if (age < CACHE_DURATION && cache.installed) {
        return { installed: cache.installed, latest: cache.latest, hasUpdate: cache.hasUpdate };
      }
    }
  } catch {}

  // Get installed version
  let installed;
  try {
    const r = spawnSync("claude", ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["pipe", "pipe", "pipe"],
      shell: true,
    });
    if (r.status !== 0) return null;
    const match = r.stdout.trim().match(/(\d+\.\d+\.\d+)/);
    installed = match ? match[1] : null;
    if (!installed) return null;
  } catch {
    return null;
  }

  // Get latest version from npm registry
  let latest;
  try {
    const r = spawnSync("curl", [
      "-s",
      "https://registry.npmjs.org/@anthropic-ai/claude-code/latest"
    ], {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (r.status !== 0) return null;
    const data = JSON.parse(r.stdout);
    latest = data.version;
    if (!latest) return null;
  } catch {
    return null;
  }

  const hasUpdate = compareSemver(latest, installed) > 0;

  // Cache result
  try {
    fs.writeFileSync(cachePath, JSON.stringify({
      timestamp: Date.now() / 1000,
      installed,
      latest,
      hasUpdate,
    }));
  } catch {}

  return { installed, latest, hasUpdate };
}

// ====== Main ======

function main() {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (input += chunk));
  process.stdin.on("end", () => {
    try {
      const data = JSON.parse(input);

      // === Shared data ===
      const model = (data.model && data.model.display_name) || "Claude";
      const ctx = data.context_window || {};
      const pct = ctx.used_percentage != null ? ctx.used_percentage : 0;
      const totalTokens = (ctx.total_input_tokens || 0) + (ctx.total_output_tokens || 0);
      const maxTokens = ctx.context_window_size || 200000;
      const color = getContextColor(pct);
      const cost = data.cost && data.cost.total_cost_usd != null ? data.cost.total_cost_usd : 0;
      const cwd = (data.workspace && data.workspace.current_dir) || data.cwd || "";
      const repos = discoverRepos(cwd);

      // ====== LINE 1: Main info ======
      const parts = [];
      const wsName = resolveWorkspaceName(cwd);
      if (wsName) parts.push(`${c.bold}${c.white}${wsName}${c.reset}`);
      parts.push(`${c.bold}${c.cyan}${model}${c.reset}`);
      parts.push(
        `${c.dim}Ctx:${c.reset} ${color}${pct}% ${makeBar(pct, 8)}${c.reset} ${c.dim}${formatTokens(totalTokens)}/${formatTokens(maxTokens)}${c.reset}`
      );
      parts.push(`${c.dim}${c.reset}${c.white}${cost.toFixed(4)}${c.reset}`);
      if (repos.length === 1 && repos[0].isCwd) {
        const br = getGitBranch(repos[0].path);
        if (br) parts.push(`${c.magenta}${br}${c.reset}`);
      } else if (repos.length >= 1) {
        const segs = repos.map((r) => {
          const br = getGitBranch(r.path);
          return br ? `${c.dim}${r.name}:${c.reset}${c.magenta}${br}${c.reset}` : "";
        }).filter(Boolean);
        if (segs.length) parts.push(segs.join(" "));
      }
      const line1 = parts.join(` ${c.gray}|${c.reset} `);

      // ====== LINE 2: Date + Session ======
      const now = new Date();
      const dd = String(now.getDate()).padStart(2, "0");
      const mm = String(now.getMonth() + 1).padStart(2, "0");
      const yyyy = now.getFullYear();
      const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
      const dayName = days[now.getDay()];

      const durationMs = data.cost && data.cost.total_duration_ms != null ? data.cost.total_duration_ms : 0;
      const totalSec = Math.floor(durationMs / 1000);
      const hours = Math.floor(totalSec / 3600);
      const mins = Math.floor((totalSec % 3600) / 60);
      const durationStr = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

      let sessionColor;
      if (hours >= 3) sessionColor = c.red;
      else if (hours >= 2) sessionColor = c.yellow;
      else sessionColor = c.green;
      const warning = hours >= 3 ? ` \u26A0` : "";

      const datePart = `${c.dim}${dd}/${mm}/${yyyy}${c.reset} ${c.gray}-${c.reset} ${c.bold}${c.white}${dayName}${c.reset}`;
      const sessionPart = `${c.dim}Session:${c.reset} ${sessionColor}\u25CF ${durationStr}${warning}${c.reset}`;

      // Account info
      const account = getAccountEmail();
      const accountPart = account && account.email
        ? `${c.dim}Acc:${c.reset} ${c.cyan}${account.email}${c.reset}` +
          (account.orgName ? ` ${c.dim}(${account.orgName})${c.reset}` : "")
        : "";

      let line2 = datePart + ` ${c.gray}|${c.reset} ` + sessionPart;
      if (accountPart) line2 += ` ${c.gray}|${c.reset} ` + accountPart;

      // ====== LINE 3: Rate limits (5h + 7d) ======
      let line3;
      const usageData = fetchUsageData();
      if (usageData && (usageData.five_hour || usageData.seven_day)) {
        const parts3 = [];
        const fh = formatUsage(usageData, "five_hour", 5, false);
        if (fh) {
          parts3.push(
            `${c.dim}5h:${c.reset} ${fh.color}${fh.bar} ${fh.usedPct}%${c.reset} ${c.dim}\u2192 ${fh.resetLabel}${c.reset}`
          );
        }
        const sd = formatUsage(usageData, "seven_day", 7 * 24, true);
        if (sd) {
          parts3.push(
            `${c.dim}7d:${c.reset} ${sd.color}${sd.bar} ${sd.usedPct}%${c.reset} ${c.dim}\u2192 ${sd.resetLabel}${c.reset}`
          );
        }
        line3 = parts3.length > 0
          ? parts3.join(` ${c.gray}|${c.reset} `)
          : `${c.dim}Rate limits:${c.reset} ${c.gray}N/A${c.reset}`;
      } else {
        line3 = `${c.dim}Rate limits:${c.reset} ${c.gray}N/A${c.reset}`;
      }

      // ====== LINE 4: Git status ======
      function formatStatus(gs) {
        if (!gs) return null;
        const sp = [];
        if (gs.staged > 0) sp.push(`${c.green}+${gs.staged}${c.reset}`);
        if (gs.modified > 0) sp.push(`${c.yellow}!${gs.modified}${c.reset}`);
        if (gs.deleted > 0) sp.push(`${c.red}x${gs.deleted}${c.reset}`);
        if (gs.renamed > 0) sp.push(`${c.blue}r${gs.renamed}${c.reset}`);
        if (gs.untracked > 0) sp.push(`${c.gray}?${gs.untracked}${c.reset}`);
        if (gs.conflicted > 0) sp.push(`${c.red}=${gs.conflicted}${c.reset}`);
        if (gs.stashed > 0) sp.push(`${c.magenta}${gs.stashed}${c.reset}`);
        if (gs.ahead > 0 && gs.behind > 0) sp.push(`${c.cyan}<>${gs.ahead}/${gs.behind}${c.reset}`);
        else if (gs.ahead > 0) sp.push(`${c.cyan}>${gs.ahead}${c.reset}`);
        else if (gs.behind > 0) sp.push(`${c.cyan}<${gs.behind}${c.reset}`);
        return sp.length > 0 ? sp.join(" ") : `${c.green}\u2713 clean${c.reset}`;
      }

      let line4;
      if (repos.length === 0) {
        line4 = `${c.dim}Git:${c.reset} ${c.gray}not a repo${c.reset}`;
      } else if (repos.length === 1 && repos[0].isCwd) {
        const f = formatStatus(getGitStatus(repos[0].path));
        line4 = `${c.dim}Git:${c.reset} ${f || `${c.gray}not a repo${c.reset}`}`;
      } else {
        const segs = repos.map((r) => {
          const f = formatStatus(getGitStatus(r.path));
          return f ? `${c.bold}${r.name}:${c.reset} ${f}` : null;
        }).filter(Boolean);
        line4 = `${c.dim}Git:${c.reset} ${segs.join(` ${c.gray}|${c.reset} `)}`;
      }

      // ====== LINE 5: Update check ======
      let line5;
      const upd = checkForUpdate();
      if (upd) {
        line5 = upd.hasUpdate
          ? `${c.yellow}\u2B06 Update: ${upd.installed} \u2192 ${upd.latest}${c.reset}`
          : `${c.dim}v${upd.installed}${c.reset} ${c.green}\u2713 latest${c.reset}`;
      } else {
        line5 = `${c.dim}Version:${c.reset} ${c.gray}N/A${c.reset}`;
      }

      // ====== LINE 6: Agent (conditional) ======
      const agentName = data.agent && data.agent.name ? data.agent.name : "";
      const line6 = agentName
        ? `${c.cyan}\u{1F504}${c.reset} ${c.dim}Agent:${c.reset} ${c.bold}${c.cyan}${agentName}${c.reset}`
        : "";

      // ====== Output ======
      let output = [line1, line2, line3, line4, line5].join("\n");
      if (line6) output += "\n" + line6;
      process.stdout.write(output);
    } catch {
      process.stdout.write("statusline error");
    }
  });
}

main();
