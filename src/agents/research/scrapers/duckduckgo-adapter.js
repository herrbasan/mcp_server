import { assertNotChallenged } from './engine-block.js';

// Kept as a default engine: its wall keyed on the `HeadlessChrome` UA token, not
// on the client itself, so the browser agent's UA alignment gets real results
// (probed 2026-11-27, issue #93). The challenge detection below stays because a
// wall can return under volume, and an empty result set must never be reported
// as "no results" when it was a wall.
const CHALLENGE_MARKERS = {
  url: [],
  selectors: ['[data-testid="anomaly-modal"]'],
  text: ['bots use DuckDuckGo too', 'Select all squares containing', 'Bots use DuckDuckGo']
};

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function extractSearchResults(page) {
  return await page.evaluate(() => {
    const items = [];

    document.querySelectorAll('[data-testid="result"]').forEach(el => {
      const linkEl = el.querySelector('[data-testid="result-title-a"]');
      const snippetEl = el.querySelector('[data-result="snippet"]');

      if (linkEl && linkEl.href) {
        const url = linkEl.href;
        const title = linkEl.textContent.trim();

        if (!url.includes('duckduckgo.com') && title.length > 0) {
          items.push({
            title,
            url,
            snippet: snippetEl ? snippetEl.textContent.trim() : ''
          });
        }
      }
    });

    return items;
  });
}

export async function searchDuckDuckGo(query, browserServer, timeoutMs = 15000) {
  console.error(`[DuckDuckGo] Searching: "${query}"`);

  if (!browserServer) {
    throw new Error('browserServer is required for searchDuckDuckGo');
  }

  const pageHandle = await browserServer.getPage();
  const { page, markUsed, close } = pageHandle;
  const startTime = Date.now();

  try {
    await page.goto(`https://duckduckgo.com/?q=${encodeURIComponent(query)}&ia=web`, {
      waitUntil: 'networkidle0',
      timeout: timeoutMs
    });

    await sleep(2000);

    const results = await extractSearchResults(page);

    if (results.length === 0) {
      await assertNotChallenged(page, 'DuckDuckGo', CHALLENGE_MARKERS);
    }

    console.error(`[DuckDuckGo] Found ${results.length} results in ${Date.now() - startTime}ms`);
    return results;

  } catch (error) {
    console.error(`[DuckDuckGo] Error: ${error.message}`);
    throw error;
  } finally {
    // Same leak as the Google adapter: a page per search, never closed, until
    // the pile was restored into every new window (2026-10-14).
    markUsed();
    await close();
  }
}
