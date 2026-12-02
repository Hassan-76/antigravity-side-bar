(() => {
  const $ = (id) => document.getElementById(id);

  const els = {
    errBanner: $('err-banner'),
    convSelect: $('conv-select'),
    jumpBtn: $('jump-btn'),
    runBadge: $('run-badge'),
    modelName: $('model-name'),
    projectPill: $('project-pill'),
    pctValue: $('pct-value'),
    tokensRatio: $('tokens-ratio'),
    barTrack: $('bar-track'),
    barFill: $('bar-fill'),
    barThreshold: $('bar-threshold'),
    thresholdTag: $('threshold-tag'),
    remainingText: $('remaining-text'),
    thresholdPill: $('threshold-pill'),
    compactHistory: $('compact-history'),
    planSourceBtn: $('plan-source-btn'),
    msNav: $('milestone-nav'),
    msPrev: $('ms-prev'),
    msNext: $('ms-next'),
    msIndicator: $('ms-indicator'),
    planName: $('plan-name'),
    planPct: $('plan-pct'),
    planCount: $('plan-count'),
    planFill: $('plan-fill'),
    planSteps: $('plan-steps'),
    statFresh: $('stat-fresh'),
    statCached: $('stat-cached'),
    statOutput: $('stat-output'),
    statHit: $('stat-hit'),
    statTurns: $('stat-turns'),
    statSteps: $('stat-steps'),
    mcpUsedCount: $('mcp-used-count'),
    mcpUsedList: $('mcp-used-list'),
    mcpLoadedCount: $('mcp-loaded-count'),
    mcpLoadedList: $('mcp-loaded-list'),
    toolsSummary: $('tools-summary'),
    recentTools: $('recent-tools'),
  };

  const MIN_THRESHOLD = 50;
  const MAX_THRESHOLD = 95;

  const hostConvId = window.sidecar?.conversationId || '';
  let selectedConvId = hostConvId;
  let currentThreshold = 72;
  let autoCompactEnabled = true;
  let draggingThreshold = false;
  let latestUsedPct = 0;
  let knownBuildStamp = null;
  let workspaceUris = [];
  let selectedPlanSourceId = '';
  let lastPlanSources = [];
  let selectedMilestoneIdx = null;
  let lastRenderedPlan = null;
  let pendingJumpReset = false;
  let sawPaneHideSinceJump = false;
  let jumpFallbackTimer = null;
  let hostActivityMarker = '';

  function fmtNum(n) {
    const num = Number(n || 0);
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
    return String(num);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function clampThreshold(val) {
    return Math.min(MAX_THRESHOLD, Math.max(MIN_THRESHOLD, Math.round(Number(val) || 72)));
  }

  function showError(msg) {
    if (!msg) {
      els.errBanner.classList.add('hidden');
      els.errBanner.textContent = '';
      return;
    }
    els.errBanner.classList.remove('hidden');
    els.errBanner.textContent = `Side Bar error: ${msg}`;
  }

  async function apiGet(path) {
    const fn = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await fn(path, { method: 'GET' });
    if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(path, body) {
    const fn = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await fn(path, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
    return res.json();
  }

  function applyThresholdUI(pct, enabled) {
    els.barThreshold.style.left = `${pct}%`;
    els.barThreshold.setAttribute('aria-valuenow', String(pct));
    els.barThreshold.classList.toggle('paused', !enabled);
    els.thresholdTag.textContent = `${pct}%`;

    els.thresholdPill.classList.toggle('off', !enabled);
    els.thresholdPill.textContent = enabled
      ? `Auto-compact @ ${pct}%`
      : `Auto-compact OFF (${pct}%)`;

    els.barFill.classList.remove('warn', 'danger');
    if (latestUsedPct >= pct) {
      els.barFill.classList.add('danger');
    } else if (latestUsedPct >= 50) {
      els.barFill.classList.add('warn');
    }
  }

  function updateJumpButton(activeId) {
    const canJump = Boolean(activeId && window.sidecar?.ui?.toggleConversation);
    const isOther = Boolean(activeId && hostConvId && activeId !== hostConvId);
    els.jumpBtn.disabled = !canJump || (hostConvId && activeId === hostConvId);
    els.jumpBtn.classList.toggle('other', isOther);
    els.jumpBtn.textContent = isOther ? '↗ Jump' : 'Current';
    els.jumpBtn.title = isOther
      ? 'Switch Antigravity to this conversation'
      : 'Already viewing this conversation';
  }

  function getActiveMilestoneIndex(milestones) {
    const inProg = milestones.findIndex((m) => m.status === 'in_progress');
    if (inProg >= 0) return inProg;
    const notDone = milestones.findIndex((m) => m.status !== 'done');
    if (notDone >= 0) return notDone;
    return Math.max(0, milestones.length - 1);
  }

  function renderPlan(planData) {
    const sources = planData?.sources || [];
    lastPlanSources = sources;

    let plan = sources.find((s) => s.id === selectedPlanSourceId) || planData?.activePlan || null;
    lastRenderedPlan = plan;
    if (!plan) {
      selectedPlanSourceId = '';
      selectedMilestoneIdx = null;
      els.planSourceBtn.classList.add('hidden');
      els.msNav.classList.add('hidden');
      els.planName.textContent = 'No active plan';
      els.planPct.textContent = '—';
      els.planCount.textContent = '0/0';
      els.planFill.style.width = '0%';
      els.planSteps.innerHTML =
        '<li class="subtle-text">Make a plan first (/plan, PLAN.md, or task.md) to track progress here.</li>';
      return;
    }

    selectedPlanSourceId = plan.id;
    els.planSourceBtn.classList.remove('hidden');
    els.planSourceBtn.textContent =
      sources.length > 1 ? `${plan.sourceLabel} ▾` : plan.sourceLabel;
    els.planSourceBtn.title =
      sources.length > 1
        ? `Click to cycle plan source (${sources.length} available)`
        : plan.filePath || plan.sourceLabel;

    const milestones = Array.isArray(plan.milestones) && plan.milestones.length > 0 ? plan.milestones : null;
    let display = plan;
    if (milestones) {
      const idx = selectedMilestoneIdx !== null
        ? Math.max(0, Math.min(selectedMilestoneIdx, milestones.length - 1))
        : getActiveMilestoneIndex(milestones);
      display = milestones[idx];
      if (milestones.length > 1) {
        els.msNav.classList.remove('hidden');
        els.msIndicator.textContent = `M${idx + 1}/${milestones.length}`;
        els.msPrev.disabled = idx <= 0;
        els.msNext.disabled = idx >= milestones.length - 1;
      } else {
        els.msNav.classList.add('hidden');
      }
    } else {
      els.msNav.classList.add('hidden');
    }

    els.planName.textContent = display.title || plan.title;
    els.planName.title = milestones && milestones.length > 1
      ? `${display.title} (Overall: ${plan.doneCount}/${plan.totalCount}, ${plan.pct}%)`
      : (display.title || plan.title);
    els.planPct.textContent = `${display.pct}%`;
    els.planCount.textContent = `${display.doneCount}/${display.totalCount}`;
    els.planFill.style.width = `${display.pct}%`;

    const iconFor = {
      done: '✓',
      in_progress: '◉',
      pending: '○',
      skipped: '–',
      failed: '!',
    };

    els.planSteps.innerHTML = (display.items || [])
      .map((item) => {
        const st = item.status || 'pending';
        return `<li class="plan-step ${escapeHtml(st)}">
          <span class="step-icon">${iconFor[st] || '○'}</span>
          <span class="step-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</span>
        </li>`;
      })
      .join('');
  }

  function render(data) {
    showError('');
    const recent = data.recentConversations || [];
    const activeId = data.activeConversationId || '';

    const cleanProjectName = (obj) => {
      if (!obj) return '';
      if (obj.projectId === 'outside-of-project') return '';
      if (!obj.projectName || obj.projectName === 'Outside of Project') return '';
      return obj.projectName;
    };

    const optionsHtml = recent
      .map((c) => {
        const pName = cleanProjectName(c);
        const label = pName ? `${c.title} · ${pName}` : c.title;
        return `<option value="${escapeHtml(c.id)}" ${c.id === activeId ? 'selected' : ''}>${escapeHtml(label)}</option>`;
      })
      .join('');
    if (els.convSelect.innerHTML !== optionsHtml) {
      els.convSelect.innerHTML = optionsHtml || '<option value="">No active chats</option>';
    }
    if (activeId && els.convSelect.value !== activeId) {
      els.convSelect.value = activeId;
    }

    updateJumpButton(activeId);

    const projName = cleanProjectName(data.conversation);
    if (projName) {
      els.projectPill.classList.remove('hidden');
      els.projectPill.textContent = projName;
    } else {
      els.projectPill.classList.add('hidden');
    }

    const runState = data.conversation?.runState || 'RUN_STATE_IDLE';
    const isRunning = runState === 'RUN_STATE_RUNNING';
    els.runBadge.classList.toggle('running', isRunning);
    els.runBadge.textContent = isRunning ? 'WORKING' : 'IDLE';

    const m = data.metrics;
    const settings = data.settings || { autoCompactEnabled: true, thresholdPct: 72 };
    if (!draggingThreshold) {
      currentThreshold = clampThreshold(settings.thresholdPct);
      autoCompactEnabled = Boolean(settings.autoCompactEnabled);
    }

    if (m) {
      latestUsedPct = Number(m.usedPct || 0);
      const approxPrefix = m.compactedPendingTurn ? '~' : '';
      const compactNote = m.compactedPendingTurn ? ' (compacted)' : '';
      els.modelName.textContent = m.modelName || 'Active model';
      els.pctValue.textContent = `${approxPrefix}${m.usedPct.toFixed(1)}%`;
      els.tokensRatio.textContent = `${approxPrefix}${fmtNum(m.contextTokens)} / ${fmtNum(m.windowSize)} tokens${compactNote}`;
      els.remainingText.textContent = `${approxPrefix}${m.remainingPct.toFixed(1)}% free`;
      els.barFill.style.width = `${Math.min(100, m.usedPct)}%`;

      const latest = m.latestTurn;
      els.statFresh.textContent = fmtNum(latest?.inputTokens || 0);
      els.statCached.textContent = fmtNum(latest?.cacheReadTokens || 0);
      els.statOutput.textContent = fmtNum(latest?.outputTokens || 0);
      els.statHit.textContent = `${m.totals.cacheHitPct}%`;
      els.statTurns.textContent = String(m.totals.turnCount);
      els.statSteps.textContent = String(m.totals.stepCount);

      const mcpUsed = m.mcpUsed || [];
      els.mcpUsedCount.textContent = `${mcpUsed.length} used`;
      els.mcpUsedList.innerHTML = mcpUsed.length
        ? mcpUsed
            .map(
              (s) => `<span class="chip active" title="Tools: ${escapeHtml(s.tools.join(', '))}">
                <span class="chip-dot"></span>
                <span>${escapeHtml(s.server)}</span>
                <span class="chip-count">${s.calls}x</span>
                <span class="chip-meta">${escapeHtml(s.lastTool)}</span>
              </span>`
            )
            .join('')
        : '<span class="subtle-text">No MCP calls in this chat yet</span>';

      const toolList = m.recentTools || [];
      const topTools = (m.toolBreakdown || [])
        .slice(0, 3)
        .map((t) => `${t.name} (${t.count})`)
        .join(' · ');
      els.toolsSummary.textContent = topTools;
      els.recentTools.innerHTML = toolList.length
        ? toolList
            .slice(0, 8)
            .map(
              (t) => `<li class="tool-item">
                <span class="tool-name">${escapeHtml(t.name)}</span>
                <span class="tool-detail">${escapeHtml(t.detail || '')}</span>
              </li>`
            )
            .join('')
        : '<li class="subtle-text">No tool calls recorded yet</li>';
    } else {
      latestUsedPct = 0;
      els.modelName.textContent = 'No transcript yet';
      els.pctValue.textContent = '0.0%';
      els.tokensRatio.textContent = '0 / 1.05M tokens';
      els.barFill.style.width = '0%';
    }

    applyThresholdUI(currentThreshold, autoCompactEnabled);
    renderPlan(data.plan);

    const loaded = data.mcp?.servers || [];
    els.mcpLoadedCount.textContent = `${loaded.filter((s) => s.enabled).length} ready`;
    els.mcpLoadedList.innerHTML = loaded.length
      ? loaded
          .map(
            (s) => `<span class="chip ${s.enabled ? '' : 'disabled'}" title="${escapeHtml((s.sampleTools || []).join(', '))}">
              <span class="chip-dot"></span>
              <span>${escapeHtml(s.id)}</span>
              ${
                s.toolCount != null
                  ? `<span class="chip-meta">${s.toolCount} tools</span>`
                  : `<span class="chip-meta">${s.enabled ? 'ready' : 'off'}</span>`
              }
            </span>`
          )
          .join('')
      : '<span class="subtle-text">None detected</span>';

    const log = data.autoCompactLog || [];
    if (log.length) {
      els.compactHistory.classList.remove('hidden');
      els.compactHistory.textContent = `Last auto-compact: ${log[0].title} (${log[0].pct}% -> ${log[0].status})`;
    } else {
      els.compactHistory.classList.add('hidden');
    }
  }

  function clearJumpResetWatchers() {
    pendingJumpReset = false;
    sawPaneHideSinceJump = false;
    if (jumpFallbackTimer) {
      clearTimeout(jumpFallbackTimer);
      jumpFallbackTimer = null;
    }
  }

  function resetToCurrentChat() {
    clearJumpResetWatchers();
    if (!hostConvId || selectedConvId === hostConvId) return;
    selectedConvId = hostConvId;
    selectedPlanSourceId = '';
    selectedMilestoneIdx = null;
    refresh();
  }

  function checkHostActivityReset(data) {
    if (!hostConvId) return;
    const hostConv = (data?.recentConversations || []).find((c) => c.id === hostConvId);
    const marker = hostConv ? `${hostConv.mtimeMs || ''}:${hostConv.runState || ''}` : '';
    if (pendingJumpReset && hostActivityMarker && marker && marker !== hostActivityMarker) {
      resetToCurrentChat();
      return;
    }
    hostActivityMarker = marker;
  }

  async function refresh() {
    if (draggingThreshold) return;
    try {
      const params = new URLSearchParams();
      if (selectedConvId) params.set('conversationId', selectedConvId);
      if (workspaceUris.length) params.set('workspaces', JSON.stringify(workspaceUris));
      const qs = params.toString();
      const data = await apiGet(`/api/state${qs ? `?${qs}` : ''}`);
      if (data.buildStamp !== undefined) {
        if (knownBuildStamp === null) {
          knownBuildStamp = data.buildStamp;
        } else if (data.buildStamp !== knownBuildStamp && !draggingThreshold) {
          window.location.reload();
          return;
        }
      }
      if (!selectedConvId && data.activeConversationId) {
        selectedConvId = data.activeConversationId;
      }
      checkHostActivityReset(data);
      render(data);
    } catch (err) {
      showError(err?.message || String(err));
    }
  }

  async function saveSettings(enabled, threshold) {
    try {
      const saved = await apiPost('/api/settings', {
        autoCompactEnabled: enabled,
        thresholdPct: threshold,
      });
      currentThreshold = clampThreshold(saved.thresholdPct);
      autoCompactEnabled = Boolean(saved.autoCompactEnabled);
      applyThresholdUI(currentThreshold, autoCompactEnabled);
    } catch (err) {
      showError(err?.message || String(err));
    }
  }

  function pctFromPointer(clientX) {
    const rect = els.barTrack.getBoundingClientRect();
    if (!rect.width) return currentThreshold;
    const rawPct = ((clientX - rect.left) / rect.width) * 100;
    return clampThreshold(rawPct);
  }

  els.barThreshold.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    draggingThreshold = true;
    els.barThreshold.classList.add('dragging');
    els.barThreshold.setPointerCapture(e.pointerId);
    currentThreshold = pctFromPointer(e.clientX);
    applyThresholdUI(currentThreshold, autoCompactEnabled);
  });

  els.barThreshold.addEventListener('pointermove', (e) => {
    if (!draggingThreshold) return;
    currentThreshold = pctFromPointer(e.clientX);
    applyThresholdUI(currentThreshold, autoCompactEnabled);
  });

  const finishDrag = (e) => {
    if (!draggingThreshold) return;
    draggingThreshold = false;
    els.barThreshold.classList.remove('dragging');
    if (e?.pointerId !== undefined && els.barThreshold.hasPointerCapture?.(e.pointerId)) {
      els.barThreshold.releasePointerCapture(e.pointerId);
    }
    saveSettings(autoCompactEnabled, currentThreshold);
  };

  els.barThreshold.addEventListener('pointerup', finishDrag);
  els.barThreshold.addEventListener('pointercancel', finishDrag);

  els.barThreshold.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      e.preventDefault();
      currentThreshold = clampThreshold(currentThreshold - 1);
      applyThresholdUI(currentThreshold, autoCompactEnabled);
      saveSettings(autoCompactEnabled, currentThreshold);
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      e.preventDefault();
      currentThreshold = clampThreshold(currentThreshold + 1);
      applyThresholdUI(currentThreshold, autoCompactEnabled);
      saveSettings(autoCompactEnabled, currentThreshold);
    }
  });

  els.thresholdPill.addEventListener('click', () => {
    autoCompactEnabled = !autoCompactEnabled;
    applyThresholdUI(currentThreshold, autoCompactEnabled);
    saveSettings(autoCompactEnabled, currentThreshold);
  });

  els.convSelect.addEventListener('change', () => {
    clearJumpResetWatchers();
    selectedConvId = els.convSelect.value;
    selectedPlanSourceId = '';
    selectedMilestoneIdx = null;
    refresh();
  });

  els.jumpBtn.addEventListener('click', () => {
    if (!selectedConvId) return;
    if (hostConvId && selectedConvId !== hostConvId) {
      clearJumpResetWatchers();
      pendingJumpReset = true;
      jumpFallbackTimer = setTimeout(() => {
        if (pendingJumpReset && !sawPaneHideSinceJump) {
          resetToCurrentChat();
        }
      }, 450);
    }
    if (window.sidecar?.ui?.toggleConversation) {
      window.sidecar.ui.toggleConversation(selectedConvId);
    }
  });

  const handlePaneHidden = () => {
    if (!pendingJumpReset) return;
    sawPaneHideSinceJump = true;
    if (jumpFallbackTimer) {
      clearTimeout(jumpFallbackTimer);
      jumpFallbackTimer = null;
    }
  };

  const handlePaneReturn = () => {
    if (!pendingJumpReset) return;
    if (sawPaneHideSinceJump) {
      resetToCurrentChat();
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) handlePaneHidden();
    else handlePaneReturn();
  });

  window.addEventListener('pageshow', handlePaneReturn);
  window.addEventListener('focus', () => {
    if (pendingJumpReset) resetToCurrentChat();
  });

  if (typeof IntersectionObserver === 'function' && document.body) {
    const visObserver = new IntersectionObserver((entries) => {
      const visible = entries.some((e) => e.isIntersecting);
      if (!visible) handlePaneHidden();
      else handlePaneReturn();
    });
    visObserver.observe(document.body);
  }

  els.planSourceBtn.addEventListener('click', () => {
    if (lastPlanSources.length > 1) {
      const idx = lastPlanSources.findIndex((s) => s.id === selectedPlanSourceId);
      const next = lastPlanSources[(idx + 1) % lastPlanSources.length];
      selectedPlanSourceId = next.id;
      selectedMilestoneIdx = null;
      renderPlan({ activePlan: next, sources: lastPlanSources });
      return;
    }
    const cur = lastPlanSources[0];
    if (cur?.filePath && window.sidecar?.ui?.toggleAuxPane) {
      const uri = 'file:///' + cur.filePath.replace(/\\/g, '/').replace(/^\/+/, '');
      window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
    }
  });

  const stepMilestone = (delta) => {
    const milestones = lastRenderedPlan?.milestones;
    if (!Array.isArray(milestones) || milestones.length <= 1) return;
    const cur = selectedMilestoneIdx !== null
      ? Math.max(0, Math.min(selectedMilestoneIdx, milestones.length - 1))
      : getActiveMilestoneIndex(milestones);
    selectedMilestoneIdx = Math.max(0, Math.min(milestones.length - 1, cur + delta));
    renderPlan({ activePlan: lastRenderedPlan, sources: lastPlanSources });
  };

  els.msPrev.addEventListener('click', () => stepMilestone(-1));
  els.msNext.addEventListener('click', () => stepMilestone(1));

  if (window.sidecar?.onWorkspaceChange) {
    window.sidecar.onWorkspaceChange((uris) => {
      workspaceUris = Array.isArray(uris) ? uris : [];
      refresh();
    });
  }

  refresh();
  setInterval(refresh, 2000);
})();
