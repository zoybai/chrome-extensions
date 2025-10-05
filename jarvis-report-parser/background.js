// background.js — MV3 Service Worker
// This script is the central coordinator for the extension.
// Flow:
// 1. User clicks "Parse" in the side panel.
// 2. A message is received here to start the job.
// 3. It injects a function into the active tab to find the target row and extract links.
// 4. It filters those links based on the user's URL filter.
// 5. A concurrent worker pool is created based on the user's setting.
// 6. Each worker opens a tab and injects a self-contained parser function.
// 7. It collects results, manages tab lifecycle, and reports progress and final data back to the side panel.

const DBG = { enabled: true, verbose: true, mirror: true }; // Debugging flags, defaults ON
(function initDbg() {
  chrome.storage.local.get(["jarvis_debug_enabled", "jarvis_debug_verbose", "jarvis_debug_mirror"], st => {
    DBG.enabled = st.jarvis_debug_enabled !== undefined ? !!st.jarvis_debug_enabled : true;
    DBG.verbose = st.jarvis_debug_verbose !== undefined ? !!st.jarvis_debug_verbose : true;
    DBG.mirror = st.jarvis_debug_mirror !== undefined ? !!st.jarvis_debug_mirror : true;
  });
  chrome.storage.onChanged.addListener((chg, area) => {
    if (area !== "local") return;
    if ("jarvis_debug_enabled" in chg) DBG.enabled = !!chg.jarvis_debug_enabled.newValue;
    if ("jarvis_debug_verbose" in chg) DBG.verbose = !!chg.jarvis_debug_verbose.newValue;
    if ("jarvis_debug_mirror" in chg) DBG.mirror = !!chg.jarvis_debug_mirror.newValue;
  });
})();

/**
 * Centralized logging function for the background script.
 * @param {'log'|'info'|'warn'|'error'} level - The console log level.
 * @param {string} msg - The message to log.
 * @param {*} [extra] - Optional additional data to log.
 */
function blog(level, msg, extra) {
  if (!DBG.enabled) return;
  const t = new Date().toISOString();
  try {
    (console[level] || console.log)(`[${t}] [bg] ${msg}`, extra || "");
  } catch {}
  if (DBG.mirror) {
    chrome.runtime.sendMessage({ type: "DEBUG_EVENT", payload: { t, ctx: "bg", level, msg, extra } }).catch(() => {});
  }
}

/**
 * A tracer utility for logging function entry and exit.
 * @param {string} fn - The name of the function being traced.
 * @param {Array<*>} args - The arguments passed to the function.
 * @returns {(result:*, err:*) => void} A function to be called on exit.
 */
function traceEnter(fn, args) {
  if (!(DBG.enabled && DBG.verbose)) return () => {};
  const start = performance.now();
  const safeArgs = (() => { try { return JSON.parse(JSON.stringify(args)); } catch { return args; } })();
  blog("log", `→ ${fn}(${Array.isArray(safeArgs) ? safeArgs.map(String).join(", ") : ""})`);
  return (result, err) => {
    const dur = (performance.now() - start).toFixed(1);
    if (err) blog("error", `✖ ${fn} threw after ${dur}ms`, String(err));
    else blog("log", `← ${fn} returned in ${dur}ms`);
  };
}


// --- Global Job State & Configuration ---
let JOB = null;
const genId = () => Math.random().toString(36).slice(2);
const DEFAULT_URL_FILTER = "#/reports/";


// --- Extension Setup & Event Listeners ---
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

chrome.action.onClicked.addListener(async (tab) => {
  try { await chrome.sidePanel.open({ windowId: tab.windowId }); } catch (e) {}
});

function sendAll(msg) { chrome.runtime.sendMessage(msg).catch(() => {}); }


// --- First-Level Parsing (Active Tab) ---

const getLinksFromPageFunc = (commit) => {
  // This function is injected into the main page to find the starting links.
  const HIGHLIGHT_CLASS = "jarvis-match-highlight";
  const STYLE_ID = "jarvis-match-style";

  const injectHighlightStyle = () => {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style"); style.id = STYLE_ID;
    style.textContent = `.${HIGHLIGHT_CLASS} { outline: 2px solid #f59e0b !important; background: #fff7ed !important; }`;
    document.head.appendChild(style);
  };

  const normalizeSpace = (s) => (s || "").replace(/\s+/g, " ").trim();
  const getText = (el) => normalizeSpace(el.textContent || "");
  const getCells = (tr) => Array.from(tr.querySelectorAll("td, th"));

  const extractLinksFromCells = (cells) => {
    const linkMap = new Map();
    for (const cell of cells) {
      for (const a of cell.querySelectorAll("a[href]")) {
        if (!linkMap.has(a.href)) linkMap.set(a.href, { url: a.href, text: getText(a) });
      }
    }
    return Array.from(linkMap.values());
  };

  const findBiggestTable = () => Array.from(document.querySelectorAll("table")).reduce((b, c) => (!b || c.querySelectorAll("td, th").length > b.querySelectorAll("td, th").length) ? c : b, null);

  try {
    injectHighlightStyle();
    const table = findBiggestTable();
    if (!table) return { ok: false, error: "No table found on page." };
    
    const commitLower = (commit || "").toLowerCase();
    if (!commitLower) return { ok: false, error: "Commit ID cannot be empty." };

    for (const row of table.querySelectorAll("tr")) {
      if (getText(row).toLowerCase().includes(commitLower)) {
        document.querySelectorAll(`.${HIGHLIGHT_CLASS}`).forEach(el => el.classList.remove(HIGHLIGHT_CLASS));
        row.classList.add(HIGHLIGHT_CLASS);
        return { ok: true, links: extractLinksFromCells(getCells(row)) };
      }
    }
    return { ok: false, error: `No row containing commit '${commit}' found.` };
  } catch (e) {
    return { ok: false, error: e.stack || e.message };
  }
};


async function injectAndGetLinks(activeTabId, commit) {
  const end = traceEnter("injectAndGetLinks", [commit]);
  const results = await chrome.scripting.executeScript({
    target: { tabId: activeTabId },
    func: getLinksFromPageFunc,
    args: [commit],
  });
  const res = results?.[0]?.result;
  if (!res) throw new Error("Script injection failed or returned no result for first-level parse.");
  if (!res.ok) throw new Error(res.error || "Failed to find commit row.");
  
  blog("info", `Found ${res.links?.length || 0} links from row via injected function.`);
  end(res);
  return { links: res.links };
}


// --- Second-Level Parsing (Background Tabs) ---

/**
 * This is the self-contained parser function that gets injected into each background tab.
 * It contains all logic from the old secondlevel.js file.
 */
const parseSecondLevelPageFunc = async (keywords) => {
    // Note: This function runs in an isolated world on the target page.
    // It cannot access any variables from the background script.
    // All helper functions must be defined within this scope.

    const normalize = (s) => (s || "").replace(/\s+/g, " ").trim();
    const getCells = (tr) => Array.from(tr.querySelectorAll("td, th"));

    const getAntDesignHeader = (doc) => {
        const headerTable = doc.querySelector(".ant-table-header > table");
        if (!headerTable) return null;
        const headerCells = Array.from(headerTable.querySelectorAll("thead th"));
        if (!headerCells.length) return null;
        const headerTexts = headerCells.map(th => normalize(th.textContent));
        if (headerTexts.length > 0 && headerTexts[0] === "") headerTexts[0] = "Test Case";
        return headerTexts;
    };

    const getAntDesignDataRows = (table) => Array.from(table.querySelectorAll("tr.ant-table-row")).map(getCells);

    const waitForTableToStabilize = async (stableMs = 1500, timeoutMs = 20000) => {
        const startTime = Date.now();
        let lastRowCount = -1, stableTime = 0;
        while (Date.now() - startTime < timeoutMs) {
            const currentRows = document.querySelectorAll(".ant-table-body tr.ant-table-row, table tr").length;
            if (currentRows > 0 && currentRows === lastRowCount) {
                if (stableTime === 0) stableTime = Date.now();
                else if (Date.now() - stableTime >= stableMs) return;
            } else {
                stableTime = 0;
            }
            lastRowCount = currentRows;
            await new Promise(resolve => setTimeout(resolve, 250));
        }
    };

    const getTableData = async () => {
        await waitForTableToStabilize();
        const antHeader = getAntDesignHeader(document);
        const antBodyTable = document.querySelector(".ant-table-body > table");
        if (antHeader && antBodyTable) {
            return { header: antHeader, dataRows: getAntDesignDataRows(antBodyTable) };
        }
        throw new Error("Could not find a valid Ant Design data table on the page.");
    };

    const filterRowsByKeywords = (dataRows, header, keywords) => {
        const TESTCASE_HEADER_RE = /\b(test(?:\s*case|_?case|name|id)?|test-?id|testid|case|tc|spec(?:ification)?|scenario)\b/i;
        const searchIndices = header.map((h, i) => (TESTCASE_HEADER_RE.test(h) ? i : -1)).filter(i => i !== -1);
        const targetIndices = searchIndices.length > 0 ? searchIndices : header.map((_, i) => i);
        const patterns = keywords.map(kw => ({ kw, re: new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), "i") }));
        const matches = [];

        for (const [rowIndex, rowCells] of dataRows.entries()) {
            const haystack = targetIndices.map(i => rowCells[i] ? normalize(rowCells[i].textContent) : "").join(" ");
            const matchedKws = patterns.filter(p => p.re.test(haystack)).map(p => p.kw);
            if (matchedKws.length > 0) {
                const rowData = Object.fromEntries(header.map((h, i) => [h, rowCells[i] ? normalize(rowCells[i].textContent) : ""]));
                matches.push({ index: rowIndex, row: rowData, matchedTestcases: matchedKws });
            }
        }
        return matches;
    };
    
    // Main execution block inside the injected function
    try {
        const { header, dataRows } = await getTableData();
        const matches = filterRowsByKeywords(dataRows, header, keywords || []);
        const allMatchedKeywords = Array.from(new Set(matches.flatMap(m => m.matchedTestcases)));
        return { ok: true, matches, header, matchedKeywords: allMatchedKeywords };
    } catch (e) {
        return { ok: false, error: e.stack || e.message };
    }
};

function waitTabComplete(tabId, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            chrome.tabs.onUpdated.removeListener(listener);
            reject(new Error("Tab load timeout"));
        }, timeoutMs);

        function listener(updatedTabId, changeInfo) {
            if (updatedTabId === tabId && changeInfo.status === "complete") {
                clearTimeout(timer);
                chrome.tabs.onUpdated.removeListener(listener);
                resolve();
            }
        }
        chrome.tabs.onUpdated.addListener(listener);
    });
}

async function parseInBackgroundTab(url, testcaseArr) {
  const end = traceEnter("parseInBackgroundTab", [url, testcaseArr]);
  let tabId;
  try {
    const created = await chrome.tabs.create({ url, active: false });
    tabId = created.id;
    await waitTabComplete(tabId);
    
    // ATOMIC INJECTION AND EXECUTION
    const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: parseSecondLevelPageFunc,
        args: [testcaseArr]
    });

    const res = results?.[0]?.result;
    if (!res) throw new Error("Second-level parser injection failed or returned no result.");
    
    end(res);
    return { res, tabId };
  } catch (e) {
    end(undefined, e);
    if (tabId) { try { await chrome.tabs.remove(tabId); } catch {} }
    throw e;
  }
}

// --- Main Job Logic ---
async function runJob({ commit, testcases, keepHitTabs, urlFilter, concurrency = 4 }) {
  const end = traceEnter("runJob", [commit, testcases, keepHitTabs, urlFilter, concurrency]);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) throw new Error("No active tab.");

  const testcaseArr = (testcases || "").split(",").map(s => s.trim()).filter(Boolean);
  const { links } = await injectAndGetLinks(tab.id, commit);
  
  const filteredLinks = (links || []).filter(li => li.url.includes(urlFilter || DEFAULT_URL_FILTER));

  Object.assign(JOB, { total: filteredLinks.length });
  sendAll({ type: "JOB_INIT", jobId: JOB.jobId, total: JOB.total, totalAll: links.length, urlFilter });

  const linkQueue = [...filteredLinks];

  const processLink = async (link) => {
    let matched = false, resultLink = link, tempTabId = null;
    try {
      const { res, tabId } = await parseInBackgroundTab(link.url, testcaseArr);
      tempTabId = tabId;
      matched = !!(res?.ok && res.matches?.length);
      if (matched) {
        resultLink = { ...link, matchedKeywords: res.matchedKeywords || [] };
        JOB.filteredLinks.push(resultLink);
        blog("info", "HIT", { url: link.url, matchedKeywords: res.matchedKeywords });
        if (!keepHitTabs) { try { await chrome.tabs.remove(tabId); } catch {} }
      } else {
        blog("info", "MISS", { url: link.url, error: res?.error });
        try { await chrome.tabs.remove(tabId); } catch {}
      }
    } catch (e) {
      blog("warn", "A link failed to parse", { url: link.url, error: String(e) });
      if (tempTabId) { try { await chrome.tabs.remove(tempTabId); } catch {} }
    }
    JOB.done++;
    sendAll({ type: "JOB_TICK", jobId: JOB.jobId, done: JOB.done, total: JOB.total, matched, link: resultLink });
  };

  const worker = async (id) => {
      blog('log', `Worker ${id} starting.`);
      while (linkQueue.length > 0) {
          const link = linkQueue.shift();
          if (link) await processLink(link);
      }
      blog('log', `Worker ${id} finished.`);
  };

  const numWorkers = Math.max(1, Math.min(concurrency, linkQueue.length));
  blog('info', `Spawning ${numWorkers} concurrent workers.`);
  await Promise.all(Array.from({ length: numWorkers }, (_, i) => worker(i + 1)));

  JOB.csvContent = ["second_level_url,second_level_link_text,matched_keywords", ...JOB.filteredLinks.map(l => `"${l.url.replace(/"/g, '""')}","${(l.text || "").replace(/"/g, '""')}","${(l.matchedKeywords || []).join(';')}"`)].join("\n");
  JOB.jsonContent = JSON.stringify({ job: JOB }, null, 2);
  
  sendAll({ type: "JOB_EXPORTS", jobId: JOB.jobId, csvContent: JOB.csvContent, jsonContent: JOB.jsonContent });
  sendAll({ type: "JOB_DONE", jobId: JOB.jobId, total: JOB.total, filteredCount: JOB.filteredLinks.length });
  end();
}

// --- Message Listener for Side Panel Communication ---
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (!msg) return;
    if (msg.type === "START_PARSE") {
      const jobId = genId();
      JOB = { jobId, ...msg, done: 0, total: 0, filteredLinks: [] };
      sendResponse({ jobId });
      runJob(JOB).catch(e => {
        blog("error", "runJob failed unexpectedly", e);
        const errorMsg = e instanceof Error ? (e.stack || e.message) : String(e);
        sendAll({ type: "JOB_DONE", jobId, error: `Job failed: ${errorMsg}` });
      });
    } else if (msg.type === "GET_STATUS") {
      sendResponse(JOB || null);
    }
  })();
  return true;
});
