// logger.js — A shared logging utility for all extension contexts.
// This script creates a global factory `window.JarvisDebug.createLogger(contextName)`
// which produces a logger instance that prefixes all messages with a timestamp and context name.
// It also centrally manages debug flags stored in `chrome.storage.local`.

(function (global) {
  // S holds the shared state for logging settings.
  // Defaults are ON, ensuring logs are captured unless explicitly disabled.
  const S = {
    enabled: true, // Master switch for all logging.
    verbose: true, // Toggles detailed function entry/exit tracing.
    mirror: true,  // Toggles sending log events to the side panel for display.
    ready: false   // Flag to ensure settings are loaded only once.
  };

  /**
   * Generates a standard ISO timestamp string.
   * @returns {string} The current timestamp.
   */
  const TS = () => new Date().toISOString();

  /**
   * Loads debugging flags from chrome.storage.local once.
   * It also sets up a listener to react to changes in these flags,
   * allowing for real-time toggling of debug settings from the UI.
   */
  function loadFlagsOnce() {
    if (S.ready) return;
    try {
      // Fetch the current stored values.
      chrome.storage.local.get(
        ["jarvis_debug_enabled", "jarvis_debug_verbose", "jarvis_debug_mirror"],
        st => {
          if (chrome.runtime.lastError) {
            // This can happen in contexts where storage is unavailable. Ignore it.
            return;
          }
          // Set state from storage, falling back to defaults if a value is not yet stored.
          S.enabled = st.jarvis_debug_enabled !== undefined ? !!st.jarvis_debug_enabled : true;
          S.verbose = st.jarvis_debug_verbose !== undefined ? !!st.jarvis_debug_verbose : true;
          S.mirror  = st.jarvis_debug_mirror  !== undefined ? !!st.jarvis_debug_mirror  : true;
          S.ready = true;
        }
      );

      // Listen for any changes to the flags in storage.
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        if ("jarvis_debug_enabled" in changes) S.enabled = !!changes.jarvis_debug_enabled.newValue;
        if ("jarvis_debug_verbose" in changes) S.verbose = !!changes.jarvis_debug_verbose.newValue;
        if ("jarvis_debug_mirror"  in changes) S.mirror  = !!changes.jarvis_debug_mirror.newValue;
      });
    } catch (e) {
      // Catch errors in case the chrome APIs are not available (e.g., in a test environment).
    }
  }
  loadFlagsOnce();

  /**
   * Forwards a log event to other parts of the extension (primarily the side panel).
   * This is what allows logs from background/content scripts to be "mirrored" in the UI.
   * @param {object} event - The formatted log event object.
   */
  function mirror(event) {
    if (!S.mirror) return;
    try {
      // Use `chrome.runtime.sendMessage` which broadcasts the message to all listening contexts.
      // A .catch() is added to suppress errors if no context is listening (e.g., panel is closed).
      chrome.runtime.sendMessage({ type: "DEBUG_EVENT", payload: event }).catch(() => {});
    } catch { /* Suppress errors if runtime is not available */ }
  }

  /**
   * Formats a log entry into a standardized object.
   * @param {string} ctx - The context name (e.g., "bg", "panel").
   * @param {string} level - The log level (e.g., "info", "error").
   * @param {string} msg - The log message.
   * @param {*} [extra] - Optional extra data to include.
   * @returns {object} The formatted log event object.
   */
  function formatEvent(ctx, level, msg, extra) {
    return { t: TS(), ctx, level, msg, extra };
  }

  /**
   * Creates a new logger instance for a specific context.
   * @param {string} ctx - The name of the context (e.g., "bg", "panel", "content").
   * @returns {object} A logger object with log, info, warn, error, and traceEnter methods.
   */
  function createLogger(ctx) {
    /**
     * The core output function for the logger instance.
     * @param {string} level - The log level.
     * @param {string} msg - The message.
     * @param {*} [extra] - Optional data.
     */
    function out(level, msg, extra) {
      if (!S.enabled) return; // Respect the master switch.
      const event = formatEvent(ctx, level, msg, extra);
      try {
        // Log to the context's own console.
        (console[level] || console.log)(`[${event.t}] [${ctx}] ${msg}`, extra || "");
      } catch {}
      // Mirror the event to other extension parts.
      mirror(event);
    }

    /**
     * A utility for tracing function execution time and arguments/return values.
     * @param {string} fnName - The name of the function to trace.
     * @param {Array} args - The arguments passed to the function.
     * @returns {function} A callback to be invoked when the function exits.
     */
    function traceEnter(fnName, args) {
      if (!(S.enabled && S.verbose)) return () => {}; // Respect both flags.
      const start = performance.now();
      // Safely clone arguments for logging to avoid issues with mutable objects.
      const safeArgs = (() => { try { return JSON.parse(JSON.stringify(args)); } catch { return args; } })();
      
      out("log", `→ ${fnName}(${Array.isArray(safeArgs) ? safeArgs.map(String).join(", ") : ""})`);
      
      // Return a function that logs the exit, duration, and result/error.
      return (result, error) => {
        const duration = (performance.now() - start).toFixed(1);
        if (error) {
          out("error", `✖ ${fnName} threw after ${duration}ms`, { error: String(error) });
        } else {
          // Safely clone the result for logging.
          const safeResult = (() => { try { return JSON.parse(JSON.stringify(result)); } catch { return { result: "..." }; } })();
          out("log", `← ${fnName} returned in ${duration}ms`, safeResult);
        }
      };
    }

    // Expose the public API for the logger instance.
    return {
      log:   (m, e) => out("log", m, e),
      info:  (m, e) => out("info", m, e),
      warn:  (m, e) => out("warn", m, e),
      error: (m, e) => out("error", m, e),
      traceEnter,
    };
  }

  // Attach the factory to the global window object.
  global.JarvisDebug = { createLogger };
})(window);
