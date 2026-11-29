import { assertNotChallenged } from './engine-block.js';

// Bing is the replacement for DuckDuckGo, which now challenges the headless
// profile on every query — including its html.duckduckgo.com endpoint (issue #93,
// 2026-11-27). Bing renders organic results server-side into #b_results.
const CHALLENGE_MARKERS = {
  url: ['/challenge', '/verify'],
  selectors: [],
  text: ['One last step', 'verify you are a human', 'unusual traffic', 'Before you continue']
};

function searchUrl(query) {
  return `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=en`;
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function extractSearchResults(page) {
  return await page.evaluate(() => {
    const items = [];

    // Bing hands every organic link through bing.com/ck/a?u=a1<base64url>. The
    // redirect would still scrape, but the citation and the query-aware URL
    // ranking would both be reading tracking junk, so the target is decoded.
    const resolveTarget = (href) => {
      try {
        const parsed = new URL(href);
        if (!/(^|\.)bing\.com$/.test(parsed.hostname)) return href;
        const u = parsed.searchParams.get('u');
        if (!u || !u.startsWith('a1')) return href;
        const b64 = u.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        return atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
      } catch {
        return href;
      }
    };

    document.querySelectorAll('#b_results > li.b_algo').forEach(el => {
      const linkEl = el.querySelector('h2 a[href]');
      if (!linkEl) return;

      const snippetEl = el.querySelector('.b_caption p, .b_snippet, p');
      const title = linkEl.textContent.trim();
      if (!title) return;

      items.push({
        title,
        url: resolveTarget(linkEl.href),
        snippet: snippetEl ? snippetEl.textContent.trim() : ''
      });
    });

    return items;
  });
}

export async function searchBing(query, browserServer, timeoutMs = 15000) {
  if (!browserServer) {
    throw new Error('browserServer is required for searchBing');
  }

  const pageHandle = await browserServer.getPage();
  const { page, markUsed, close } = pageHandle;
  const startTime = Date.now();

  try {
    await page.goto(searchUrl(query), {
      waitUntil: 'domcontentloaded',
      timeout: timeoutMs
    });

    const deadline = Date.now() + 5000;
    let results = [];
    for (;;) {
      results = await extractSearchResults(page);
      if (results.length > 0 || Date.now() >= deadline) break;
      await sleep(250);
    }

    if (results.length === 0) {
      await assertNotChallenged(page, 'Bing', CHALLENGE_MARKERS);
    }

    console.error(`[Bing] Found ${results.length} results in ${Date.now() - startTime}ms`);
    return results;

  } catch (error) {
    console.error(`[Bing] Error: ${error.message}`);
    throw error;
  } finally {
    markUsed();
    await close();
  }
}
