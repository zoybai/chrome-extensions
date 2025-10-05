// Turn DOM into your desired list format.
// Mirrors Python: href last path segment -> 7 chars; title first line.
function formatFromRoot(root) {
  const anchors = Array.from(root.querySelectorAll('h4 span a[href*="commits"]'));
  const lines = anchors.map(a => {
    const href = a.href || a.getAttribute('href') || '';
    if (!href) return null;

    // Last non-empty segment, then first 7 chars.
    const last = href.split('/').filter(Boolean).pop() || '';
    const short = last.substring(0, 7);

    // Prefer title attribute; fallback to textContent.
    const title = (a.getAttribute('title') || a.textContent || '')
      .split('\n')[0]
      .trim();

    return `[${short}](${href}): ${title}`;
  }).filter(Boolean);

  // Deduplicate while preserving order.
  return Array.from(new Set(lines)).join('\n') + (lines.length ? '\n' : '');
}

async function parseCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return '';

  // Inject a function into the page and get its return value.
  // Requires "scripting" + "activeTab" or host_permissions. MV3 detail.  🡒 docs
  // https://developer.chrome.com/docs/extensions/reference/api/scripting
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      const anchors = Array.from(document.querySelectorAll('h4 span a[href*="commits"]'));
      const lines = anchors.map(a => {
        const href = a.href || a.getAttribute('href') || '';
        if (!href) return null;
        const last = href.split('/').filter(Boolean).pop() || '';
        const short = last.substring(0, 7);
        const title = (a.getAttribute('title') || a.textContent || '')
          .split('\n')[0]
          .trim();
        return `[${short}](${href}): ${title}`;
      }).filter(Boolean);
      return Array.from(new Set(lines)).join('\n') + (lines.length ? '\n' : '');
    }
  });

  return result || '';
}

document.getElementById('parse-tab').addEventListener('click', async () => {
  const out = document.getElementById('out');
  out.value = 'Parsing…';
  try {
    out.value = await parseCurrentTab();
  } catch (e) {
    out.value = `Error: ${e.message}`;
  }
});

document.getElementById('copy').addEventListener('click', async () => {
  const text = document.getElementById('out').value;
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    // Some environments may require a user gesture or permission.
    console.error(e);
  }
});

document.getElementById('parse-file').addEventListener('click', async () => {
  const input = document.getElementById('file');
  const file = input.files?.[0];
  const out = document.getElementById('out');
  if (!file) {
    out.value = 'Choose an .html file first.';
    return;
  }
  const text = await file.text();
  const doc = new DOMParser().parseFromString(text, 'text/html');
  out.value = formatFromRoot(doc);
});
