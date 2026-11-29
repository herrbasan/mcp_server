// A search engine answering with a challenge is not an empty result set. The
// adapters used to return [] here, research reported "returned no URLs", and the
// bot wall that caused it stayed invisible for weeks (issue #93, 2026-11-27:
// DuckDuckGo served its "select all squares containing a duck" modal, Google its
// /sorry/index redirect, and both read as "no results").
//
// Selectors come first because the challenge pages are localised — the profile
// renders German, and the English body text ("bots use DuckDuckGo too") never
// matched the modal that was right there in the DOM.
export class EngineChallengeError extends Error {
  constructor(engine, evidence, url) {
    super(`${engine} served a bot challenge (matched "${evidence}") at ${url}`);
    this.name = 'EngineChallengeError';
    this.engine = engine;
    this.evidence = evidence;
    this.url = url;
  }
}

export async function assertNotChallenged(page, engine, markers) {
  const url = page.url();
  const urlMarker = markers.url?.find(marker => url.includes(marker));
  if (urlMarker) throw new EngineChallengeError(engine, urlMarker, url);

  const probe = await page.evaluate((marks) => {
    for (const selector of marks.selectors ?? []) {
      if (document.querySelector(selector)) return selector;
    }
    const text = document.body ? document.body.innerText : '';
    for (const marker of marks.text ?? []) {
      if (text.includes(marker)) return marker;
    }
    return null;
  }, markers);

  if (probe) throw new EngineChallengeError(engine, probe, url);
}
