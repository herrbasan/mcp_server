import { assertNotChallenged } from './engine-block.js';

// Navigate straight to /search. The old flow loaded the homepage, typed into the
// box and pressed Enter, which left the page sitting on google.com for the full
// 15 s navigation timeout — no results, no error, no clue why (issue #93).
const CHALLENGE_MARKERS = {
  url: ['/sorry/'],
  selectors: ['form[action*="consent"]', 'form#captcha-form', 'div#recaptcha'],
  text: ['unusual traffic', 'not a robot', 'Before you continue']
};

function searchUrl(query) {
  return `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en&gl=us`;
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function extractSearchResults(page) {
  return await page.evaluate(() => {
    const items = [];
    const seen = new Set();

    // .tF2Cxc is the organic result block; .g and div[data-hveid] are the older
    // and wider containers, kept as fallbacks when the class names change.
    const selectors = ['.tF2Cxc', '.g', 'div[data-hveid]'];

    for (const selector of selectors) {
      for (const el of document.querySelectorAll(selector)) {
        const linkEl = el.querySelector('a[href^="http"]');
        const titleEl = el.querySelector('h3');

        if (!linkEl || !titleEl) continue;

        const url = linkEl.href;
        if (url.includes('google.com/search') || url.includes('support.google.com')) continue;
        if (seen.has(url)) continue;
        seen.add(url);

        const snippetEl = el.querySelector('.VwiC3b, .s, .yXK7lf');
        items.push({
          title: titleEl.textContent.trim(),
          url,
          snippet: snippetEl ? snippetEl.textContent.trim() : ''
        });
      }

      if (items.length > 0) break;
    }

    return items;
  });
}

export async function searchGoogle(query, browserServer, timeoutMs = 15000) {
  if (!browserServer) {
    throw new Error('browserServer is required for searchGoogle');
  }

  const pageHandle = await browserServer.getPage();
  const { page, markUsed, close } = pageHandle;
  const startTime = Date.now();

  try {
    await page.goto(searchUrl(query), {
      waitUntil: 'domcontentloaded',
      timeout: timeoutMs
    });

    // Results are server-rendered, but the AI overview and result list can land
    // a moment after domcontentloaded.
    const deadline = Date.now() + 5000;
    let results = [];
    for (;;) {
      results = await extractSearchResults(page);
      if (results.length > 0 || Date.now() >= deadline) break;
      await sleep(250);
    }

    if (results.length === 0) {
      await assertNotChallenged(page, 'Google', CHALLENGE_MARKERS);
    }

    console.error(`[Google] Found ${results.length} results in ${Date.now() - startTime}ms`);
    return results;

  } catch (error) {
    console.error(`[Google] Error: ${error.message}`);
    throw error;
  } finally {
    // The page's work is done once results are read — the results are plain
    // objects. Leaving it open leaked a tab per search: the engine pages were
    // the bulk of the pile that grew into ~50 restored tabs (2026-10-14).
    markUsed();
    await close();
  }
}
