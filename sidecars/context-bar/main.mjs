/**
 * Side Bar backend for Antigravity Desktop App.
 *
 * Tracks live token/context usage from transcript.jsonl, project plan & step
 * progress (workspace PLAN.md/TASK.md, brain task.md/plan.md, and update_steps),
 * active MCP servers and recent tool usage, and triggers /compact automatically
 * when an idle conversation crosses the configured threshold (default 72%).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, fileURLToPath as uriToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_DATA_DIR = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
const CONFIG_DIR = join(homedir(), '.gemini', 'config');
const STATE_DIR = join(APP_DATA_DIR, 'sidecar_data', 'context-bar');
const STATE_FILE = join(STATE_DIR, 'state.json');

const DEFAULT_CONTEXT_WINDOW = 1048576; // 1M binary tokens (matches agy)
const COMPACT_COOLDOWN_MS = 120 * 1000;
const MONITOR_INTERVAL_MS = 4000;
const ACTIVE_WINDOW_MS = 15 * 60 * 1000;

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const WORKSPACE_PLAN_CANDIDATES = [
  'MILESTONES.md',
  'PLAN.md',
  'TASK.md',
  'TODO.md',
  'ROADMAP.md',
  join('.agents', 'milestones.md'),
  join('.agents', 'plan.md'),
  join('.agents', 'task.md'),
  join('docs', 'plan.md'),
];

const BRAIN_PLAN_CANDIDATES = ['task.md', 'plan.md', 'implementation_plan.md'];

const transcriptCache = new Map();

function safeReadJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return fallback;
  }
}

function loadState() {
  const saved = safeReadJson(STATE_FILE, {});
  const threshold = Number(saved?.thresholdPct);
  return {
    autoCompactEnabled: saved?.autoCompactEnabled !== false,
    thresholdPct: Number.isFinite(threshold) ? Math.min(95, Math.max(50, Math.round(threshold))) : 72,
    compactedMarkers: saved?.compactedMarkers && typeof saved.compactedMarkers === 'object' ? saved.compactedMarkers : {},
    autoCompactLog: Array.isArray(saved?.autoCompactLog) ? saved.autoCompactLog.slice(0, 12) : [],
  };
}

function saveState(state) {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8');
  } catch (err) {
    console.error('[side-bar] failed to save state:', err.message);
  }
}

function modelWindowSize(modelName = '') {
  const m = String(modelName).toLowerCase();
  if (m.includes('claude')) return 200000;
  if (m.includes('gpt')) return 128000;
  return DEFAULT_CONTEXT_WINDOW;
}

function formatModelLabel(modelId = '') {
  if (!modelId) return 'Unknown model';
  return String(modelId)
    .replace(/^gemini-4-hydrogen-high$/i, 'Gemini 4 Hydrogen (High)')
    .replace(/^gemini-4-hydrogen/i, 'Gemini 4 Hydrogen')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function fromFileUri(uri) {
  if (!uri || typeof uri !== 'string') return '';
  if (!uri.startsWith('file://')) return uri;
  try {
    return uriToPath(uri);
  } catch {
    return '';
  }
}

function loadProjectsIndex() {
  const projectsDir = join(CONFIG_DIR, 'projects');
  const map = new Map();
  if (!existsSync(projectsDir)) return map;

  for (const file of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.json')) continue;
    const data = safeReadJson(join(projectsDir, file.name), null);
    if (!data?.id || data.id === 'outside-of-project') continue;
    const folders = [];
    const resources = data?.projectResources?.resources;
    if (Array.isArray(resources)) {
      for (const r of resources) {
        const uri = r?.gitFolder?.folderUri || r?.folder?.folderUri || r?.folderUri;
        const p = fromFileUri(uri);
        if (p) folders.push(p);
      }
    }
    map.set(data.id, {
      id: data.id,
      name: data.name || (folders[0] ? basename(folders[0]) : data.id),
      folders,
    });
  }
  return map;
}

function parseStepsArg(rawSteps) {
  if (Array.isArray(rawSteps)) return rawSteps;
  if (typeof rawSteps !== 'string') return null;
  try {
    const parsed = JSON.parse(rawSteps);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Parse a conversation's transcript.jsonl with mtime+size caching.
 */
function parseTranscript(convId) {
  const transcriptPath = join(APP_DATA_DIR, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return null;

  let st;
  try {
    st = statSync(transcriptPath);
  } catch {
    return null;
  }

  const cached = transcriptCache.get(convId);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.data;
  }

  const raw = readFileSync(transcriptPath, 'utf-8');
  const lines = raw.split(/\r?\n/);

  let latestPlanner = null;
  let firstPlannerBase = 0;
  let pendingPostCompact = null;
  let totalFreshInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let turnCount = 0;
  let userMsgCount = 0;
  let stepCount = 0;
  let currentFocus = '';
  let latestSteps = null;
  let latestStepsAt = null;
  const stepMilestones = [];
  const toolCounts = new Map();
  const mcpServerUsage = new Map();
  const recentTools = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    stepCount++;
    if (entry.type === 'USER_INPUT' || entry.source === 'USER_EXPLICIT') {
      userMsgCount++;
    }

    if (entry.type === 'CHECKPOINT') {
      pendingPostCompact = {
        stepIndex: Number(entry.step_index ?? stepCount),
        summaryTokens: Number(entry.output_tokens || 0),
        createdAt: entry.created_at || null,
      };
    }

    if (entry.type === 'PLANNER_RESPONSE') {
      turnCount++;
      const inp = Number(entry.input_tokens || 0);
      const cachedTok = Number(entry.cache_read_tokens || 0);
      const out = Number(entry.output_tokens || 0);

      totalFreshInput += inp;
      totalCacheRead += cachedTok;
      totalOutput += out;

      if (inp > 0 || cachedTok > 0 || out > 0) {
        if (!firstPlannerBase && inp + cachedTok > 0) {
          firstPlannerBase = inp + cachedTok;
        }
        pendingPostCompact = null;
        latestPlanner = {
          stepIndex: Number(entry.step_index ?? stepCount),
          model: entry.model || '',
          inputTokens: inp,
          cacheReadTokens: cachedTok,
          outputTokens: out,
          createdAt: entry.created_at || null,
        };
      }

      if (Array.isArray(entry.tool_calls)) {
        for (const tc of entry.tool_calls) {
          const name = tc?.name || 'unknown';
          toolCounts.set(name, (toolCounts.get(name) || 0) + 1);

          let detail = '';
          let mcpServer = null;
          let mcpTool = null;

          if (name === 'update_focus' && tc?.args?.focus) {
            try {
              currentFocus = JSON.parse(tc.args.focus);
            } catch {
              currentFocus = String(tc.args.focus).replace(/^"|"$/g, '');
            }
          }

          if (name === 'update_steps' && tc?.args?.steps) {
            const parsedSteps = parseStepsArg(tc.args.steps);
            if (parsedSteps && parsedSteps.length > 0) {
              const normalized = parsedSteps.map((s) => ({
                title: String(s?.title || ''),
                status: String(s?.status || 'pending'),
              }));
              latestSteps = normalized;
              latestStepsAt = entry.created_at ? Date.parse(entry.created_at) : st.mtimeMs;

              const prev = stepMilestones[stepMilestones.length - 1];
              const prevTitles = prev ? new Set(prev.items.map((x) => x.title.toLowerCase())) : null;
              let overlap = 0;
              if (prevTitles) {
                for (const s of normalized) {
                  if (prevTitles.has(s.title.toLowerCase())) overlap++;
                }
              }
              const sameBatch = prev && normalized.length > 0 && overlap >= Math.ceil(Math.min(prev.items.length, normalized.length) * 0.5);
              if (sameBatch) {
                prev.items = normalized;
                prev.at = latestStepsAt;
              } else {
                const idx = stepMilestones.length + 1;
                const focusNote = currentFocus ? `: ${currentFocus}` : '';
                stepMilestones.push({
                  id: `step-ms-${idx}`,
                  title: `Milestone ${idx}${focusNote}`,
                  items: normalized,
                  at: latestStepsAt,
                });
              }
            }
          }

          if (name === 'call_mcp_tool' && tc?.args) {
            const rawSrv = tc.args.ServerName ?? '';
            const rawTool = tc.args.ToolName ?? '';
            try { mcpServer = JSON.parse(rawSrv); } catch { mcpServer = String(rawSrv).replace(/^"|"$/g, ''); }
            try { mcpTool = JSON.parse(rawTool); } catch { mcpTool = String(rawTool).replace(/^"|"$/g, ''); }
            detail = `${mcpServer} / ${mcpTool}`;

            const cur = mcpServerUsage.get(mcpServer) || {
              server: mcpServer,
              calls: 0,
              lastTool: mcpTool,
              lastUsedAt: entry.created_at || null,
              tools: new Set(),
            };
            cur.calls++;
            cur.lastTool = mcpTool;
            cur.lastUsedAt = entry.created_at || null;
            cur.tools.add(mcpTool);
            mcpServerUsage.set(mcpServer, cur);
          }

          recentTools.push({
            name,
            detail,
            mcpServer,
            mcpTool,
            at: entry.created_at || null,
          });
          if (recentTools.length > 14) recentTools.shift();
        }
      }
    }
  }

  const modelId = latestPlanner?.model || '';
  const windowSize = modelWindowSize(modelId);
  const compactedPendingTurn = Boolean(pendingPostCompact);
  const estimatedPostCompactTokens = compactedPendingTurn
    ? (firstPlannerBase > 0 ? Math.min(firstPlannerBase, 45000) : 20000) + pendingPostCompact.summaryTokens
    : 0;
  const effectiveLatestTurn = compactedPendingTurn
    ? {
        stepIndex: pendingPostCompact.stepIndex,
        model: modelId,
        inputTokens: estimatedPostCompactTokens,
        cacheReadTokens: 0,
        outputTokens: 0,
        createdAt: pendingPostCompact.createdAt,
      }
    : latestPlanner;
  const contextTokens = effectiveLatestTurn
    ? effectiveLatestTurn.inputTokens + effectiveLatestTurn.cacheReadTokens + effectiveLatestTurn.outputTokens
    : 0;
  const usedPct = windowSize > 0 ? Math.min(100, (contextTokens / windowSize) * 100) : 0;
  const promptTotal = totalFreshInput + totalCacheRead;
  const cacheHitPct = promptTotal > 0 ? (totalCacheRead / promptTotal) * 100 : 0;

  const data = {
    conversationId: convId,
    mtimeMs: st.mtimeMs,
    fileBytes: st.size,
    modelId,
    modelName: formatModelLabel(modelId),
    windowSize,
    contextTokens,
    compactedPendingTurn,
    usedPct: Number(usedPct.toFixed(2)),
    remainingPct: Number(Math.max(0, 100 - usedPct).toFixed(2)),
    latestTurn: effectiveLatestTurn,
    totals: {
      freshInput: totalFreshInput,
      cacheRead: totalCacheRead,
      output: totalOutput,
      cacheHitPct: Number(cacheHitPct.toFixed(1)),
      turnCount,
      userMsgCount,
      stepCount,
    },
    currentFocus,
    latestSteps,
    latestStepsAt,
    stepMilestones,
    mcpUsed: Array.from(mcpServerUsage.values())
      .map((m) => ({ ...m, tools: Array.from(m.tools) }))
      .sort((a, b) => b.calls - a.calls),
    toolBreakdown: Array.from(toolCounts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8),
    recentTools: recentTools.reverse(),
  };

  transcriptCache.set(convId, { mtimeMs: st.mtimeMs, size: st.size, data });
  return data;
}

function summarizePlanItems(items, meta) {
  let doneCount = 0;
  let inProgressCount = 0;
  let skippedCount = 0;
  for (const item of items) {
    if (item.status === 'done') doneCount++;
    else if (item.status === 'in_progress') inProgressCount++;
    else if (item.status === 'skipped') skippedCount++;
  }
  const effectiveTotal = Math.max(1, items.length - skippedCount);
  const pct = items.length > 0 ? Math.min(100, Math.round((doneCount / effectiveTotal) * 100)) : 0;
  return {
    ...meta,
    items,
    doneCount,
    inProgressCount,
    totalCount: items.length,
    pct,
  };
}

function parseMarkdownChecklist(filePath, sourceLabel, kind) {
  if (!existsSync(filePath)) return null;
  let st;
  let raw;
  try {
    st = statSync(filePath);
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }

  let title = '';
  let inFence = false;
  let currentSection = '';
  const items = [];
  const sectionGroups = new Map();

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const h1 = /^#\s+(.+)$/.exec(trimmed);
    if (h1) {
      if (!title) title = h1[1].trim();
      continue;
    }

    const subH = /^#{2,3}\s+(.+)$/.exec(trimmed);
    if (subH) {
      currentSection = subH[1].trim();
      continue;
    }

    const m = /^[-*+]\s+\[([ xX/~-])\]\s+(.+)$/.exec(trimmed);
    if (m) {
      const mark = m[1].toLowerCase();
      let status = 'pending';
      if (mark === 'x') status = 'done';
      else if (mark === '/') status = 'in_progress';
      else if (mark === '~' || mark === '-') status = 'skipped';
      const item = { title: m[2].trim(), status };
      items.push(item);

      const secKey = currentSection || 'Checklist';
      if (!sectionGroups.has(secKey)) sectionGroups.set(secKey, []);
      sectionGroups.get(secKey).push(item);
    }
  }

  if (items.length === 0) {
    return parseMilestoneRoadmap(raw, filePath, sourceLabel, kind, title, st.mtimeMs);
  }

  const milestones = Array.from(sectionGroups.entries()).map(([secTitle, secItems], idx) => {
    const summary = summarizePlanItems(secItems, {
      id: `${kind}:${filePath}:ms:${idx}`,
      index: idx,
      title: secTitle,
    });
    const status = summary.doneCount >= Math.max(1, summary.totalCount - secItems.filter((x) => x.status === 'skipped').length)
      ? 'done'
      : summary.inProgressCount > 0 || summary.doneCount > 0
        ? 'in_progress'
        : 'pending';
    return { ...summary, status };
  });

  return summarizePlanItems(items, {
    id: `${kind}:${filePath}`,
    kind,
    title: title || basename(filePath),
    sourceLabel,
    filePath,
    mtimeMs: st.mtimeMs,
    milestones: milestones.length > 0 ? milestones : null,
  });
}

function parseMilestoneRoadmap(raw, filePath, sourceLabel, kind, docTitle, mtimeMs) {
  const milestones = [];
  let current = null;
  let inFence = false;

  const stripMd = (s) => String(s || '').replace(/\*\*/g, '').replace(/`/g, '').trim();
  const detectStatus = (text) => {
    const t = text.toLowerCase();
    if (/\((?:complete|completed|done|passed|verified)[^)]*\)/i.test(t) || /\b(?:complete|completed|done)\b/i.test(t)) {
      return 'done';
    }
    if (/\((?:current|in progress|active|wip)[^)]*\)/i.test(t) || /\bcurrent gate\b/i.test(t)) {
      return 'in_progress';
    }
    return 'pending';
  };

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    // Match numbered/bulleted "1. **Milestone 1 (Complete):** description" or "5. **Milestone 5 — Title:**" or "## Milestone 1 ..."
    const msMatch = /^(?:\d+\.|[-*+]|#{2,3})\s+\*{0,2}(Milestone\s+\d+[^:\r\n]*?)\*{0,2}:\s*(.*)$/i.exec(trimmed)
      || /^(?:\d+\.|[-*+]|#{2,3})\s+\*{0,2}(Milestone\s+\d+.*?)\*{0,2}\s+[—–-]\s+(.*)$/i.exec(trimmed);
    if (msMatch) {
      const msTitle = stripMd(msMatch[1]);
      const msDesc = stripMd(msMatch[2]);
      const status = detectStatus(`${msTitle} ${msDesc}`);
      current = {
        title: msTitle,
        status,
        desc: msDesc,
        items: [],
      };
      milestones.push(current);
      continue;
    }

    // Stop capturing sub-bullets on new top-level heading or horizontal rule
    if (/^#{1,3}\s+/.test(trimmed) || /^---+$/.test(trimmed)) {
      current = null;
      continue;
    }

    // Indented sub-bullets under a Milestone
    if (current && /^[-*+]\s+(.+)$/.test(trimmed)) {
      const subText = stripMd(trimmed.replace(/^[-*+]\s+/, ''));
      if (subText) {
        current.items.push({
          title: subText,
          status: current.status === 'done' ? 'done' : 'pending',
        });
      }
    }
  }

  if (milestones.length === 0) return null;

  let overallDone = 0;
  const formattedMilestones = milestones.map((ms, idx) => {
    const items = ms.items.length > 0
      ? ms.items
      : [{ title: ms.desc || ms.title, status: ms.status }];
    if (ms.status === 'done') overallDone++;
    const summary = summarizePlanItems(items, {
      id: `${kind}:${filePath}:ms:${idx}`,
      index: idx,
      title: ms.title,
    });
    return {
      ...summary,
      status: ms.status,
    };
  });

  const overallPct = Math.round((overallDone / milestones.length) * 100);
  return {
    id: `${kind}:${filePath}`,
    kind,
    title: docTitle || basename(filePath),
    sourceLabel,
    filePath,
    mtimeMs,
    items: formattedMilestones.flatMap((m) => m.items),
    doneCount: overallDone,
    inProgressCount: formattedMilestones.filter((m) => m.status === 'in_progress').length,
    totalCount: milestones.length,
    pct: overallPct,
    milestones: formattedMilestones,
  };
}

function discoverWorkspacePlanFiles(folder) {
  const results = [];
  const seen = new Set();
  const addCandidate = (full, label) => {
    const norm = full.toLowerCase();
    if (seen.has(norm) || !existsSync(full)) return;
    seen.add(norm);
    results.push({ full, label });
  };

  for (const rel of WORKSPACE_PLAN_CANDIDATES) {
    addCandidate(join(folder, rel), rel.replace(/\\/g, '/'));
  }

  const scanDirs = [
    { dir: folder, prefix: '' },
    { dir: join(folder, '.agents'), prefix: '.agents/' },
    { dir: join(folder, 'docs'), prefix: 'docs/' },
  ];
  for (const { dir, prefix } of scanDirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
        if (!/(plan|milestone|roadmap|task|todo)/i.test(entry.name)) continue;
        addCandidate(join(dir, entry.name), `${prefix}${entry.name}`);
      }
    } catch {
      // ignore
    }
  }
  return results;
}

function discoverProjectPlan(convId, folderPaths, metrics) {
  const sources = [];
  const seenFiles = new Set();

  for (const folder of folderPaths) {
    if (!folder || !existsSync(folder)) continue;
    for (const { full, label } of discoverWorkspacePlanFiles(folder)) {
      const norm = full.toLowerCase();
      if (seenFiles.has(norm)) continue;
      seenFiles.add(norm);
      const parsed = parseMarkdownChecklist(full, label, 'workspace');
      if (parsed) sources.push(parsed);
    }
  }

  if (convId) {
    const brainDir = join(APP_DATA_DIR, 'brain', convId);
    for (const fileName of BRAIN_PLAN_CANDIDATES) {
      const full = join(brainDir, fileName);
      const norm = full.toLowerCase();
      if (seenFiles.has(norm)) continue;
      seenFiles.add(norm);
      const parsed = parseMarkdownChecklist(full, fileName, 'artifact');
      if (parsed) sources.push(parsed);
    }
  }

  if (metrics?.latestSteps && metrics.latestSteps.length > 0) {
    const liveMilestones = (metrics.stepMilestones || []).map((ms, idx) => {
      const summary = summarizePlanItems(ms.items, {
        id: ms.id,
        index: idx,
        title: ms.title,
      });
      const nonSkipped = Math.max(1, summary.totalCount - ms.items.filter((x) => x.status === 'skipped').length);
      const status = summary.doneCount >= nonSkipped
        ? 'done'
        : summary.inProgressCount > 0 || summary.doneCount > 0
          ? 'in_progress'
          : 'pending';
      return { ...summary, status };
    });
    sources.push(
      summarizePlanItems(metrics.latestSteps, {
        id: 'steps:live',
        kind: 'steps',
        title: 'Active Checklist',
        sourceLabel: 'Live Steps',
        filePath: null,
        mtimeMs: metrics.latestStepsAt || metrics.mtimeMs || 0,
        milestones: liveMilestones.length > 0 ? liveMilestones : null,
      })
    );
  }

  // Prefer workspace plan files first, then artifact checklists, then newest mtime
  const rank = { workspace: 3, artifact: 2, steps: 1 };
  sources.sort((a, b) => (rank[b.kind] - rank[a.kind]) || (b.mtimeMs - a.mtimeMs));

  return {
    activePlan: sources[0] || null,
    sources,
  };
}

/**
 * Inspect installed MCP servers and active plugins on disk.
 */
function discoverMcpAndPlugins() {
  const globalCfg = safeReadJson(join(CONFIG_DIR, 'config.json'), {});
  const globalMcp = safeReadJson(join(CONFIG_DIR, 'mcp_config.json'), {});
  const pluginStates = globalCfg?.plugins || {};

  const servers = [];
  const seen = new Set();

  const mcpDir = join(APP_DATA_DIR, 'mcp');
  if (existsSync(mcpDir)) {
    for (const dir of readdirSync(mcpDir, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const folderPath = join(mcpDir, dir.name);
      const files = readdirSync(folderPath).filter((f) => f.endsWith('.json'));
      seen.add(dir.name);
      servers.push({
        id: dir.name,
        source: 'loaded',
        enabled: true,
        toolCount: files.length,
        sampleTools: files.slice(0, 4).map((f) => f.replace(/\.json$/, '')),
      });
    }
  }

  if (globalMcp?.mcpServers) {
    for (const srvName of Object.keys(globalMcp.mcpServers)) {
      if (seen.has(srvName)) continue;
      seen.add(srvName);
      servers.push({
        id: srvName,
        source: 'global',
        enabled: true,
        toolCount: null,
        sampleTools: [],
      });
    }
  }

  const pluginsDir = join(CONFIG_DIR, 'plugins');
  const plugins = [];
  if (existsSync(pluginsDir)) {
    for (const dir of readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const pName = dir.name;
      const pState = pluginStates[pName] || {};
      const enabled = pState.enabled !== false;
      const manifest = safeReadJson(join(pluginsDir, pName, 'plugin.json'), {});
      const pMcp =
        safeReadJson(join(pluginsDir, pName, 'mcp_config.json'), null) ||
        safeReadJson(join(pluginsDir, pName, 'mcp.json'), null);

      plugins.push({
        name: pName,
        displayName: manifest?.name || pName,
        enabled,
        hasMcp: Boolean(pMcp?.mcpServers),
      });

      if (pMcp?.mcpServers) {
        for (const srvKey of Object.keys(pMcp.mcpServers)) {
          const fullId = `${pName}_${srvKey}`;
          if (seen.has(fullId)) continue;
          seen.add(fullId);
          servers.push({
            id: fullId,
            source: `plugin:${pName}`,
            enabled,
            toolCount: null,
            sampleTools: [],
          });
        }
      }
    }
  }

  return {
    servers: servers.sort((a, b) => Number(b.enabled) - Number(a.enabled) || (b.toolCount || 0) - (a.toolCount || 0)),
    enabledPlugins: plugins.filter((p) => p.enabled).map((p) => p.displayName),
  };
}

/**
 * Call Antigravity's ConversationService over Connect HTTP+JSON.
 */
async function callConversationService(method, payload = {}) {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) return null;

  try {
    const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function listBrainTranscripts() {
  const brainDir = join(APP_DATA_DIR, 'brain');
  if (!existsSync(brainDir)) return [];
  const items = [];
  for (const dir of readdirSync(brainDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const tp = join(brainDir, dir.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!existsSync(tp)) continue;
    try {
      const st = statSync(tp);
      items.push({ id: dir.name, mtimeMs: st.mtimeMs });
    } catch {
      // ignore
    }
  }
  return items.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function getRecentConversations(projectsIndex) {
  const apiRes = await callConversationService('ListConversations', {
    pageSize: 25,
    includeArchived: false,
  });

  const apiList = Array.isArray(apiRes?.conversations) ? apiRes.conversations : [];
  const localTranscripts = new Map(listBrainTranscripts().map((t) => [t.id, t.mtimeMs]));

  if (apiList.length > 0) {
    return apiList
      .filter((c) => localTranscripts.has(c.id))
      .map((c) => {
        const pid = c.metadata?.projectId || '';
        const proj = pid && pid !== 'outside-of-project' ? projectsIndex.get(pid) : null;
        return {
          id: c.id,
          title: c.annotations?.title || c.state?.summary || c.id.slice(0, 8),
          projectId: pid,
          projectName: proj?.name || (pid && pid !== 'outside-of-project' ? pid : ''),
          projectFolders: proj?.folders || [],
          runState: c.state?.runState || 'RUN_STATE_IDLE',
          updateTime: c.state?.updateTime || null,
          mtimeMs: localTranscripts.get(c.id) || 0,
        };
      });
  }

  return Array.from(localTranscripts.entries())
    .slice(0, 20)
    .map(([id, mtimeMs]) => ({
      id,
      title: id.slice(0, 8),
      projectId: '',
      projectName: '',
      projectFolders: [],
      runState: 'RUN_STATE_IDLE',
      updateTime: new Date(mtimeMs).toISOString(),
      mtimeMs,
    }));
}

const app = new SidecarApp();
const STARTED_AT = Date.now();
let state = loadState();
let compactInFlight = false;

function getAssetBuildStamp() {
  let maxMtime = STARTED_AT;
  for (const fileName of ['index.html', 'styles.css', 'app.js']) {
    try {
      const m = statSync(join(__dirname, fileName)).mtimeMs;
      if (m > maxMtime) maxMtime = m;
    } catch {
      // ignore
    }
  }
  return Math.round(maxMtime);
}

async function checkAndAutoCompact(targetConvId = null) {
  if (!state.autoCompactEnabled || compactInFlight) return;

  const candidates = [];
  if (targetConvId) {
    candidates.push(targetConvId);
  } else if (process.env.ANTIGRAVITY_CONVERSATION_ID) {
    candidates.push(process.env.ANTIGRAVITY_CONVERSATION_ID);
  } else {
    const now = Date.now();
    for (const item of listBrainTranscripts().slice(0, 3)) {
      if (now - item.mtimeMs <= ACTIVE_WINDOW_MS) {
        candidates.push(item.id);
      }
    }
  }

  for (const convId of candidates) {
    const metrics = parseTranscript(convId);
    if (!metrics || !metrics.latestTurn || metrics.compactedPendingTurn) continue;
    if (metrics.usedPct < state.thresholdPct) continue;

    const marker = state.compactedMarkers[convId];
    const now = Date.now();
    if (marker) {
      const sameOrOlderStep = metrics.latestTurn.stepIndex <= marker.stepIndex;
      const withinCooldown = now - marker.atMs < COMPACT_COOLDOWN_MS;
      if (sameOrOlderStep || withinCooldown) continue;
    }

    const convInfo = await callConversationService('GetConversation', { conversationId: convId });
    const runState = convInfo?.state?.runState;
    if (runState && runState !== 'RUN_STATE_IDLE') continue;

    compactInFlight = true;
    try {
      state.compactedMarkers[convId] = {
        stepIndex: metrics.latestTurn.stepIndex,
        atMs: now,
        pct: metrics.usedPct,
      };
      saveState(state);

      const projectId = convInfo?.metadata?.projectId || process.env.ANTIGRAVITY_PROJECT_ID || undefined;
      app.sendMessage(convId, '/compact', { projectId });

      state.autoCompactLog.unshift({
        conversationId: convId,
        title: convInfo?.annotations?.title || convInfo?.state?.summary || convId.slice(0, 8),
        pct: metrics.usedPct,
        thresholdPct: state.thresholdPct,
        at: new Date().toISOString(),
        status: 'triggered',
      });
      state.autoCompactLog = state.autoCompactLog.slice(0, 12);
      saveState(state);
    } catch (err) {
      state.autoCompactLog.unshift({
        conversationId: convId,
        title: convId.slice(0, 8),
        pct: metrics.usedPct,
        thresholdPct: state.thresholdPct,
        at: new Date().toISOString(),
        status: `error: ${err.message}`,
      });
      state.autoCompactLog = state.autoCompactLog.slice(0, 12);
      saveState(state);
    } finally {
      compactInFlight = false;
    }
  }
}

for (const [route, [fileName, contentType]] of Object.entries(STATIC_FILES)) {
  app.page(route, () => {
    const body = readFileSync(join(__dirname, fileName), 'utf-8');
    return new Response(body, {
      contentType,
      headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' },
    });
  });
}

app.api('/api/state', async (data) => {
  const projectsIndex = loadProjectsIndex();
  const recent = await getRecentConversations(projectsIndex);
  const requestedId = data?.conversationId && data.conversationId !== 'null' ? data.conversationId : null;
  const activeId = requestedId || process.env.ANTIGRAVITY_CONVERSATION_ID || recent[0]?.id || null;

  const metrics = activeId ? parseTranscript(activeId) : null;
  const convInfo = activeId ? await callConversationService('GetConversation', { conversationId: activeId }) : null;
  const mcpInfo = discoverMcpAndPlugins();

  const recentMatch = recent.find((r) => r.id === activeId);
  const pid = convInfo?.metadata?.projectId || recentMatch?.projectId || '';
  const proj = projectsIndex.get(pid);

  let requestedFolders = [];
  if (typeof data?.workspaces === 'string' && data.workspaces.trim()) {
    try {
      const parsed = JSON.parse(data.workspaces);
      if (Array.isArray(parsed)) {
        requestedFolders = parsed.map(fromFileUri).filter(Boolean);
      }
    } catch {
      // ignore
    }
  }

  // Only merge active window workspace folders if viewing the host's own active conversation (or same project)
  const hostConvId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  const folderSet = new Set([
    ...(proj?.folders || []),
    ...(!requestedId || requestedId === hostConvId ? requestedFolders : []),
  ]);
  const plan = discoverProjectPlan(activeId, Array.from(folderSet), metrics);

  return {
    activeConversationId: activeId,
    conversation: convInfo
      ? {
          id: convInfo.id,
          title: convInfo.annotations?.title || convInfo.state?.summary || convInfo.id.slice(0, 8),
          projectId: pid,
          projectName: proj?.name || recentMatch?.projectName || '',
          runState: convInfo.state?.runState || 'RUN_STATE_IDLE',
          updateTime: convInfo.state?.updateTime || null,
        }
      : recentMatch || null,
    recentConversations: recent,
    metrics,
    plan,
    mcp: mcpInfo,
    settings: {
      autoCompactEnabled: state.autoCompactEnabled,
      thresholdPct: state.thresholdPct,
    },
    autoCompactLog: state.autoCompactLog,
    buildStamp: getAssetBuildStamp(),
    serverTime: new Date().toISOString(),
  };
}, 'GET');

app.api('/api/settings', (data) => {
  if (typeof data.autoCompactEnabled === 'boolean') {
    state.autoCompactEnabled = data.autoCompactEnabled;
  }
  if (data.thresholdPct !== undefined) {
    const val = Number(data.thresholdPct);
    if (Number.isFinite(val)) {
      state.thresholdPct = Math.min(95, Math.max(50, Math.round(val)));
    }
  }
  saveState(state);
  return {
    autoCompactEnabled: state.autoCompactEnabled,
    thresholdPct: state.thresholdPct,
  };
}, 'POST');

setInterval(() => {
  checkAndAutoCompact().catch((err) => {
    console.error('[side-bar] monitor error:', err.message);
  });
}, MONITOR_INTERVAL_MS);

await app.run();
