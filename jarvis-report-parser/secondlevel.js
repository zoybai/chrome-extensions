// secondlevel.js — Injected into each background tab for second-level parsing.
// This script is the core parser for the detailed report pages. Its job is to:
// 1. Wait for the report table to be fully rendered by the page's JavaScript (a crucial step for SPAs).
// 2. Intelligently identify the main data table, specifically handling the complex structure of Ant Design tables.
// 3. Extract the correct table headers, even when they are in a separate `<div>`.
// 4. Scan the table rows for the user-provided keywords.
// 5. Return the matched rows and keywords back to the background script.

(() => {
  // Use a self-invoking function to prevent polluting the global namespace of the host page.

  // Create a logger instance specific to this parsing context.
  const log = window.JarvisDebug.createLogger("tabparse");

  // --- Utilities ---

  /**
   * Normalizes whitespace in a string (trims, collapses multiple spaces).
   * @param {string} s - The input string.
   * @returns {string} The normalized string.
   */
  function normalize(s) {
    return (s || "").replace(/\s+/g, " ").trim();
  }
  
  /**
   * Truncates a string to a given length for cleaner logging.
   * @param {string} s - The input string.
   * @param {number} n - The maximum length.
   * @returns {string} The truncated string.
   */
  function trunc(s, n) {
    s = String(s ?? "");
    return s.length > n ? s.slice(0, n) + `…(+${s.length - n})` : s;
  }

  // --- Core DOM Parsing Logic ---

  /**
   * Extracts all cell (<td> or <th>) elements from a table row (<tr>).
   * @param {HTMLTableRowElement} tr - The table row element.
   * @returns {Array<HTMLTableCellElement>}
   */
  function getCells(tr) {
    return Array.from(tr.querySelectorAll("td, th"));
  }

  /**
   * Intelligently extracts headers from the Ant Design table structure.
   * It looks for the separate header table and cleans up the text.
   * @param {Document} doc - The document to search within.
   * @returns {Array<string>|null} An array of header strings, or null if not found.
   */
  function getAntDesignHeader(doc) {
    const headerTable = doc.querySelector(".ant-table-header > table");
    if (!headerTable) return null;
    const headerCells = Array.from(headerTable.querySelectorAll("thead th"));
    if (!headerCells.length) return null;

    const headerTexts = headerCells.map(th => normalize(th.textContent));
    // The first column in the report is for test names but has no visible title.
    // We assign it a logical name to make it targetable for keyword searches.
    if (headerTexts.length > 0 && headerTexts[0] === "") {
      headerTexts[0] = "Test Case";
    }
    return headerTexts;
  }

  /**
   * Extracts data rows from the Ant Design table body.
   * It specifically targets rows with the correct class and skips irrelevant ones.
   * @param {HTMLTableElement} table - The body table element.
   * @returns {Array<Array<HTMLTableCellElement>>} An array of data rows.
   */
  function getAntDesignDataRows(table) {
    // `tr.ant-table-row` is a specific selector for data-containing rows in Ant Design.
    // This avoids accidentally parsing header-like rows or spacer rows within the tbody.
    return Array.from(table.querySelectorAll("tr.ant-table-row")).map(getCells);
  }

  /**
   * A more generic way to find the largest table if the Ant Design structure is not found.
   * @param {Document} doc - The document to search.
   * @returns {{header: Array<string>, dataRows: Array<Array<HTMLTableCellElement>>}|null}
   */
  function findFallbackTable(doc) {
    const tables = Array.from(doc.querySelectorAll("table"));
    if (!tables.length) return null;

    // Find the table with the most cells as a heuristic for the main data table.
    const mainTable = tables.reduce((a, b) => (a.querySelectorAll("td, th").length > b.querySelectorAll("td, th").length ? a : b));

    const headerRow = mainTable.querySelector("thead tr");
    const header = Array.from((headerRow || mainTable.rows[0]).cells).map(cell => normalize(cell.textContent));
    
    const dataRows = Array.from(mainTable.rows)
      .slice(headerRow ? 1 : 1) // Naive skip of the first row if no thead
      .map(getCells);
      
    return { header, dataRows };
  }

  /**
   * Main function to get table data. It prioritizes the Ant Design parsing strategy.
   * @returns {Promise<{header: Array<string>, dataRows: Array<Array<HTMLTableCellElement>>}>}
   */
  async function getTableData() {
    const end = log.traceEnter("getTableData", []);

    // Wait for the table to stabilize (i.e., for the SPA to finish rendering rows).
    await waitForTableToStabilize();

    const antHeader = getAntDesignHeader(document);
    const antBodyTable = document.querySelector(".ant-table-body > table");
    
    if (antHeader && antBodyTable) {
      log.info("Ant Design table structure detected. Using specific parser.");
      const dataRows = getAntDesignDataRows(antBodyTable);
      end({ success: true, type: "Ant Design" });
      return { header: antHeader, dataRows };
    }

    log.warn("Ant Design structure not found. Reverting to generic table search.");
    const fallbackData = findFallbackTable(document);
    if (fallbackData) {
      end({ success: true, type: "Fallback" });
      return fallbackData;
    }
    
    end(null, "No table data found");
    throw new Error("Could not find a valid data table on the page.");
  }
  
  /**
   * Waits for a table to appear and for its row count to remain stable for a period,
   * indicating that dynamic rendering has likely completed.
   * @param {number} stableMs - How long the row count must be stable.
   * @param {number} timeoutMs - Max time to wait overall.
   */
  async function waitForTableToStabilize(stableMs = 1500, timeoutMs = 20000) {
    const end = log.traceEnter("waitForTableToStabilize", []);
    const startTime = Date.now();
    let lastRowCount = -1;
    let stableTime = 0;

    while (Date.now() - startTime < timeoutMs) {
        const currentRows = document.querySelectorAll(".ant-table-body tr.ant-table-row").length || document.querySelectorAll("table tr").length;
        
        if (currentRows > 0 && currentRows === lastRowCount) {
            if (stableTime === 0) {
                stableTime = Date.now();
            } else if (Date.now() - stableTime >= stableMs) {
                log.info(`Table stabilized with ${currentRows} rows.`);
                end({ success: true });
                return;
            }
        } else {
            stableTime = 0; // Reset timer if count changes or is zero
        }
        
        lastRowCount = currentRows;
        await new Promise(resolve => setTimeout(resolve, 250)); // Check every 250ms
    }
    
    log.warn("Table did not stabilize within the timeout period.");
    end(null, "Timeout");
  }


  // --- Data Processing ---
  
  // Regex to identify columns that likely contain test case names.
  const TESTCASE_HEADER_RE = /\b(test(?:\s*case|_?case|name|id)?|test-?id|testid|case|tc|spec(?:ification)?|scenario)\b/i;

  function filterRowsByKeywords(dataRows, header, keywords) {
    const end = log.traceEnter("filterRowsByKeywords", [keywords]);
    
    // 1. Identify which columns to search in based on the header text.
    const searchCols = header.map((h, i) => ({ text: h, index: i }))
                             .filter(col => TESTCASE_HEADER_RE.test(col.text));
    
    // If no specific "test case" column is found, search all columns as a fallback.
    const searchIndices = searchCols.length > 0 ? searchCols.map(c => c.index) : header.map((_, i) => i);
    log.info(`Searching for keywords in columns: ${JSON.stringify(searchIndices.map(i => header[i]))}`);

    // 2. Compile keywords into regex patterns for case-insensitive matching.
    const patterns = keywords.map(kw => ({ kw, re: new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), "i") }));
    const matches = [];

    // 3. Iterate through each data row.
    for (const [rowIndex, rowCells] of dataRows.entries()) {
      // Concatenate the text from only the target search columns.
      const haystack = searchIndices.map(i => rowCells[i] ? normalize(rowCells[i].textContent) : "").join(" ");
      
      // Find which keywords match the text in this row.
      const matchedKws = patterns.filter(p => p.re.test(haystack)).map(p => p.kw);

      if (matchedKws.length > 0) {
        // If there's a match, store the full row data and the keywords it matched.
        const rowData = Object.fromEntries(header.map((h, i) => [h, rowCells[i] ? normalize(rowCells[i].textContent) : ""]));
        matches.push({
            index: rowIndex,
            row: rowData,
            matchedTestcases: matchedKws,
        });
        log.info(`Found match for [${matchedKws.join(', ')}] in row ${rowIndex}`, {haystack: trunc(haystack, 200)});
      }
    }
    end({ count: matches.length });
    return matches;
  }
  
  // --- Main Execution on Message ---
  
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.cmd !== "secondlevel_parse") return true;

    (async () => {
      const end = log.traceEnter("secondlevel_parse", [location.href, msg.testcases]);
      try {
        const { header, dataRows } = await getTableData();
        const matches = filterRowsByKeywords(dataRows, header, msg.testcases || []);
        
        // Collect all unique keywords that were found across all matched rows.
        const allMatchedKeywords = Array.from(new Set(matches.flatMap(m => m.matchedTestcases)));

        sendResponse({ ok: true, matches, header, matchedKeywords: allMatchedKeywords });
        end({ matches: matches.length });
        
      } catch (e) {
        log.error("Parsing failed", { error: e.stack || e.message });
        sendResponse({ ok: false, error: String(e) });
        end(null, e);
      }
    })();
    
    return true; // Indicates an asynchronous response.
  });

})();
