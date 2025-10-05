// sidepanel.js — UI logic for the extension's side panel.
// This script handles:
// - Reading user input (commit, keywords, etc.).
// - Persisting settings to chrome.storage.
// - Kicking off the parsing job by messaging background.js.
// - Receiving progress updates and rendering them.
// - Displaying the final list of matched links.
// - Creating Blob URLs for downloads (as it runs in a document context).
// - Handling the debug panel and its settings.

// --- Element Cache ---
const qs = s => document.querySelector(s);
const commitEl = qs("#commit");
const testcasesEl = qs("#testcases");
const urlFilterEl = qs("#urlFilter");
const parseBtn = qs("#parseBtn");
const keepHitTabsEl = qs("#keepHitTabs");
const concurrencyEl = qs("#concurrency");
const statusEl = qs("#status");
const progBar = qs("#progBar");
const progTxt = qs("#progTxt");
const listEl = qs("#filteredList");
const openAllBtn = qs("#openAll");
const downloadsEl = qs("#downloads");
const csvLinkEl = qs("#csvLink");
const jsonLinkEl = qs("#jsonLink");

// Debug controls
const dbgEnabledEl = qs("#dbgEnabled");
const dbgVerboseEl = qs("#dbgVerbose");
const dbgMirrorEl = qs("#dbgMirror");
const dbgLogMissesEl = qs("#dbgLogMisses");
const dbgRowsModeEl = qs("#dbgRowsMode");
const dbgRowsLimitEl = qs("#dbgRowsLimit");
const dbgCellLimitEl = qs("#dbgCellLimit");
const dbgPane = qs("#debugPane");

// --- Logger & State ---
const log = window.JarvisDebug.createLogger("panel");
const STATE = { jobId: null, total: 0, done: 0, filtered: [] };

// --- UI Functions ---

function setStatus(msg, type = 'info') {
  statusEl.textContent = msg || "";
  statusEl.style.color = type === 'error' ? '#ef4444' : '#4b5563';
}

function escapeHtml(s) {
  return (s || "").replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

function setProgress(done, total) {
  STATE.done = done;
  STATE.total = total;
  const pct = total ? Math.round((done / total) * 100) : 0;
  progBar.style.width = pct + "%";
  progTxt.textContent = `${done} / ${total} (${pct}%)`;
}

/**
 * Renders a single matched link item in the results list.
 * @param {{url: string, text: string, matchedKeywords: string[]}} link - The link data.
 */
function renderFilteredLink(link) {
  const { url, text, matchedKeywords } = link;
  const li = document.createElement("li");
  const badges = (matchedKeywords || []).map(kw => `<span class="badge">${escapeHtml(kw)}</span>`).join("");
  li.innerHTML = `<a href="#" data-url="${url}">${escapeHtml(text || url)}</a><span class="badges">${badges}</span>`;
  listEl.appendChild(li);
}

/**
 * Populates the entire UI from a job snapshot object.
 * @param {object|null} snapshot - The job state from the background script.
 */
function hydrateUI(snapshot) {
  if (!snapshot) return;
  STATE.jobId = snapshot.jobId || null;
  setProgress(snapshot.done || 0, snapshot.total || 0);
  listEl.innerHTML = "";
  STATE.filtered = snapshot.filteredLinks || [];
  for (const l of STATE.filtered) renderFilteredLink(l);
  
  openAllBtn.classList.toggle("hidden", STATE.filtered.length === 0);
  
  downloadsEl.classList.add("hidden");
  if (snapshot.csvContent) {
    const csvBlob = new Blob([snapshot.csvContent], { type: "text/csv" });
    csvLinkEl.href = URL.createObjectURL(csvBlob);
    downloadsEl.classList.remove("hidden");
  }
  if (snapshot.jsonContent) {
    const jsonBlob = new Blob([snapshot.jsonContent], { type: "application/json" });
    jsonLinkEl.href = URL.createObjectURL(jsonBlob);
    downloadsEl.classList.remove("hidden");
  }
}

async function startJob(payload) {
  setStatus("Starting…");
  try {
    const { jobId } = await chrome.runtime.sendMessage({ type: "START_PARSE", ...payload });
    STATE.jobId = jobId || null;
    setStatus(jobId ? "Running…" : "Failed to start job.");
  } catch (e) {
    log.error("START_PARSE failed", e);
    setStatus(String(e), 'error');
  }
}

// --- Event Listeners ---
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || (msg.jobId && STATE.jobId && msg.jobId !== STATE.jobId)) return;
  switch (msg.type) {
    case "DEBUG_EVENT":
      if (!dbgMirrorEl.checked) return;
      const { t, ctx, level, msg: text, extra } = msg.payload || {};
      const div = document.createElement("div");
      div.innerHTML = `<span class="t">${escapeHtml(t||"").split('T')[1].slice(0,12)}</span> <span class="ctx">[${escapeHtml(ctx||"")}]</span> <span class="lvl-${escapeHtml(level||"log")}">${escapeHtml(level||"log").toUpperCase()}</span> ${escapeHtml(String(text||""))} ${extra?escapeHtml(JSON.stringify(extra)):''}`;
      dbgPane.appendChild(div);
      dbgPane.scrollTop = dbgPane.scrollHeight;
      break;
    case "JOB_INIT":
      setProgress(0, msg.total || 0);
      const ignoredCount = (msg.totalAll ?? msg.total) - (msg.total ?? 0);
      setStatus(`Found row. Parsing ${msg.total} of ${msg.totalAll} links (ignored ${ignoredCount}).`);
      break;
    case "JOB_TICK":
      setProgress(msg.done || 0, msg.total || 0);
      if (msg.matched && msg.link) {
          STATE.filtered.push(msg.link);
          renderFilteredLink(msg.link);
          openAllBtn.classList.remove("hidden");
      }
      break;
    case "JOB_EXPORTS":
      if (msg.csvContent) {
        const csvBlob = new Blob([msg.csvContent], { type: "text/csv" });
        csvLinkEl.href = URL.createObjectURL(csvBlob);
      }
      if (msg.jsonContent) {
        const jsonBlob = new Blob([msg.jsonContent], { type: "application/json" });
        jsonLinkEl.href = URL.createObjectURL(jsonBlob);
      }
      if (msg.csvContent || msg.jsonContent) {
        downloadsEl.classList.remove("hidden");
      }
      break;
    case "JOB_DONE":
      setProgress(msg.total || STATE.total, msg.total || STATE.total);
      if (msg.error) {
        setStatus(`Job failed: ${msg.error}`, 'error');
      } else {
        setStatus(`Done. Found matches in ${msg.filteredCount} / ${msg.total} links.`);
      }
      break;
  }
});

document.addEventListener("DOMContentLoaded", async () => {
  const st = await chrome.storage.local.get([
    "jarvis_commit", "jarvis_testcases", "jarvis_url_filter", "jarvis_concurrency",
    "jarvis_debug_enabled", "jarvis_debug_verbose", "jarvis_debug_mirror",
    "jarvis_debug_log_misses", "jarvis_debug_rows_mode",
    "jarvis_debug_rows_limit", "jarvis_debug_cell_limit", "jarvis_keep_hit_tabs"
  ]);

  commitEl.value = st.jarvis_commit || "";
  testcasesEl.value = st.jarvis_testcases || "";
  urlFilterEl.value = st.jarvis_url_filter || "#/reports/";
  concurrencyEl.value = st.jarvis_concurrency || "4";

  const defTrue = (v) => v === undefined ? true : !!v;
  dbgEnabledEl.checked = defTrue(st.jarvis_debug_enabled);
  dbgVerboseEl.checked = defTrue(st.jarvis_debug_verbose);
  dbgMirrorEl.checked = defTrue(st.jarvis_debug_mirror);
  dbgLogMissesEl.checked = defTrue(st.jarvis_debug_log_misses);
  dbgRowsModeEl.value = st.jarvis_debug_rows_mode || "all";
  dbgRowsLimitEl.value = (st.jarvis_debug_rows_limit ?? 0);
  dbgCellLimitEl.value = (st.jarvis_debug_cell_limit ?? 1000);
  keepHitTabsEl.checked = defTrue(st.jarvis_keep_hit_tabs);

  parseBtn.addEventListener("click", async () => {
    const payload = {
        commit: commitEl.value.trim(),
        testcases: testcasesEl.value.trim(),
        keepHitTabs: keepHitTabsEl.checked,
        urlFilter: urlFilterEl.value.trim(),
        concurrency: Number(concurrencyEl.value)
    };
    await chrome.storage.local.set({
        jarvis_commit: payload.commit,
        jarvis_testcases: payload.testcases,
        jarvis_keep_hit_tabs: payload.keepHitTabs,
        jarvis_url_filter: payload.urlFilter,
        jarvis_concurrency: payload.concurrency,
    });
    
    STATE.filtered = [];
    listEl.innerHTML = "";
    downloadsEl.classList.add("hidden");
    openAllBtn.classList.add("hidden");
    
    await startJob(payload);
  });

  listEl.addEventListener("click", (e) => {
    const a = e.target.closest("a[data-url]");
    if (a) {
        e.preventDefault();
        chrome.tabs.create({ url: a.dataset.url, active: false });
    }
  });

  openAllBtn.addEventListener("click", () => {
    for (const l of STATE.filtered) {
      chrome.tabs.create({ url: l.url, active: false });
    }
  });

  // --- Debug Panel Logic ---
  const allDebugFlags = {
      "jarvis_debug_enabled": dbgEnabledEl, "jarvis_debug_verbose": dbgVerboseEl,
      "jarvis_debug_mirror": dbgMirrorEl, "jarvis_debug_log_misses": dbgLogMissesEl,
      "jarvis_keep_hit_tabs": keepHitTabsEl,
  };
  for(const [key, el] of Object.entries(allDebugFlags)) {
      el.addEventListener("change", () => chrome.storage.local.set({ [key]: el.checked }));
  }

  const numericInputs = {
    "jarvis_concurrency": concurrencyEl,
    "jarvis_debug_rows_limit": dbgRowsLimitEl,
    "jarvis_debug_cell_limit": dbgCellLimitEl
  };
  for(const [key, el] of Object.entries(numericInputs)) {
      el.addEventListener("change", () => chrome.storage.local.set({ [key]: Number(el.value) }));
  }
  
  dbgRowsModeEl.addEventListener("change", () => {
    dbgRowsLimitEl.disabled = (dbgRowsModeEl.value !== 'first');
    chrome.storage.local.set({ "jarvis_debug_rows_mode": dbgRowsModeEl.value });
  });

  dbgRowsLimitEl.disabled = (dbgRowsModeEl.value !== 'first');

  const snapshot = await chrome.runtime.sendMessage({ type: "GET_STATUS" }).catch(() => null);
  hydrateUI(snapshot);
});
