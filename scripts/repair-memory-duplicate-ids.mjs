import { resolve } from 'node:path';
import { createNdbClient } from '../src/lib/ndb-client.js';
import { repairDuplicateMemoryIds } from '../src/agents/memory/repair-duplicate-ids.js';

function usage() {
    console.log(`Repair duplicate public memory ids (dry-run by default).

Usage:
  node scripts/repair-memory-duplicate-ids.mjs --url <ndb-url> --db <name>
  node scripts/repair-memory-duplicate-ids.mjs --url <ndb-url> --db <name> --apply --backup <new-file>

NDB_TOKEN is used when set. Apply requires a backup path that does not exist.
Stop memory writers before applying; rerun the normal memory index sync afterwards.`);
}

function parseArgs(argv) {
    const options = { apply: false, url: null, db: null, backup: null };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--apply') options.apply = true;
        else if (arg === '--url' || arg === '--db' || arg === '--backup') {
            const value = argv[++i];
            if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
            options[arg.slice(2)] = value;
        } else throw new Error(`Unknown argument: ${arg}`);
    }
    if (!options.url || !options.db) throw new Error('--url and --db are required');
    if (options.apply && !options.backup) throw new Error('--apply requires --backup <new-file>');
    if (!options.apply && options.backup) throw new Error('--backup is only valid with --apply');
    return options;
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
    usage();
} else {
    try {
        const options = parseArgs(process.argv.slice(2));
        const client = createNdbClient(options.url, { token: process.env.NDB_TOKEN || null });
        const result = await repairDuplicateMemoryIds(client.db(options.db), {
            apply: options.apply,
            backupPath: options.backup ? resolve(options.backup) : null,
        });
        console.log(JSON.stringify(result, null, 2));
        if (!result.applied && result.mappings.length) console.log('Dry run: no writes. Re-run with --apply --backup <new-file> to repair.');
        if (!result.mappings.length) console.log('No duplicate public memory ids found.');
    } catch (err) {
        console.error(`Memory duplicate-id repair failed: ${err.message}`);
        process.exitCode = 1;
    }
}
