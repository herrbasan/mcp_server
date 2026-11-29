// Search-engine adapters against the real world: the same browser agent
// research.topic borrows pages from.
//
//   npm run test:research
//
// The regression this guards is not "an engine changed its markup" — it is
// "every engine silently answers zero results" (issue #93, 2026-11-27). So the
// gate is: google and bing must return URLs, and a challenged engine must throw
// with its reason instead of reporting an empty result set.
import { init as initBrowser, shutdown } from '../src/agents/browser/index.js';
import { searchGoogle } from '../src/agents/research/scrapers/google-adapter.js';
import { searchBing } from '../src/agents/research/scrapers/bing-adapter.js';
import { searchDuckDuckGo } from '../src/agents/research/scrapers/duckduckgo-adapter.js';

const QUERY = 'Rust programming language';
const browser = await initBrowser({ config: { agents: { storage: {} } } });

let failures = 0;

for (const [name, search, required] of [
    ['google', searchGoogle, true],
    ['bing', searchBing, true],
    ['duckduckgo', searchDuckDuckGo, false]
]) {
    const started = Date.now();
    try {
        const results = await search(QUERY, browser, 15000);

        if (results.length === 0) {
            // A challenged engine must throw, never return []. Reaching here with
            // zero results means the challenge detection missed a live wall.
            console.log(`FAIL ${name}: 0 results — expected URLs or a challenge error`);
            failures++;
            continue;
        }

        const unresolved = results.filter(r => /(^|\.)bing\.com$/.test(new URL(r.url).hostname));
        if (unresolved.length > 0) {
            console.log(`FAIL ${name}: ${unresolved.length} result(s) still point at the engine, not the target`);
            failures++;
            continue;
        }

        console.log(`ok   ${name}: ${results.length} results in ${Date.now() - started}ms — ${results[0].url}`);
    } catch (e) {
        if (!required && e.name === 'EngineChallengeError') {
            console.log(`ok   ${name}: challenge reported — ${e.message}`);
            continue;
        }
        console.log(`FAIL ${name}: ${e.message}`);
        failures++;
    }
}

await shutdown().catch(() => {});

if (failures > 0) {
    console.log(`\n${failures} engine(s) failed`);
    process.exitCode = 1;
}
