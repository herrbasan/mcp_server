import { createNdbClient } from './ndb-client.js';

export const TOOL_USAGE_STATS_TOOL = 'tool_usage_stats';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ERROR_CHARS = 500;

function positiveInt(value, fallback, field) {
    const resolved = value ?? fallback;
    if (!Number.isInteger(resolved) || resolved <= 0) throw new TypeError(`tool-usage: ${field} must be a positive integer`);
    return resolved;
}

function optionalString(value) {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

function failureText(error) {
    if (error == null) return null;
    const text = typeof error === 'string' ? error : error.message || String(error);
    return text.slice(0, DEFAULT_ERROR_CHARS);
}

function emptyBucket() {
    return { calls: 0, errors: 0, duration_ms: 0 };
}

function addToBucket(bucket, row) {
    bucket.calls++;
    if (!row.ok) bucket.errors++;
    bucket.duration_ms += row.duration_ms;
}

function publicBucket(bucket) {
    return {
        ...bucket,
        avg_duration_ms: bucket.calls ? Math.round((bucket.duration_ms / bucket.calls) * 1000) / 1000 : 0,
    };
}

export class ToolUsageRecorder {
    constructor({ db, logger, maxQueue = 10_000, retentionDays = 30, maintenanceIntervalMinutes = 60, now = () => Date.now() }) {
        if (!db || typeof db.insert !== 'function') throw new TypeError('tool-usage: an nDB db handle is required');
        if (!logger || typeof logger.error !== 'function') throw new TypeError('tool-usage: logger.error is required');
        this.db = db;
        this.logger = logger;
        this.maxQueue = positiveInt(maxQueue, 10_000, 'maxQueue');
        this.retentionDays = positiveInt(retentionDays, 30, 'retentionDays');
        this.maintenanceIntervalMinutes = positiveInt(maintenanceIntervalMinutes, 60, 'maintenanceIntervalMinutes');
        this.now = now;
        this.queue = [];
        this.draining = null;
        this.maintenance = Promise.resolve();
        this.closed = false;
        this.dropped = 0;
        this.writeFailures = 0;
        this.timer = null;
    }

    async start() {
        await this.prune();
        this.timer = setInterval(() => {
            this.prune().catch(err => this.logWriteFailure('scheduled pruning', err));
        }, this.maintenanceIntervalMinutes * 60_000);
        this.timer.unref();
        return this;
    }

    logWriteFailure(operation, err, tool = null) {
        this.logger.error(`[ToolUsage] ${operation} failed; usage data is incomplete`, err, { tool }, 'ToolUsage');
    }

    record({ tool, ok, duration_ms, client = null, session = null, error = null, ts = null }) {
        if (this.closed) {
            this.dropped++;
            this.logger.error('[ToolUsage] recorder is closed; dropping a completed call', null, { tool }, 'ToolUsage');
            return;
        }
        if (this.queue.length >= this.maxQueue) {
            this.dropped++;
            this.logger.error(`[ToolUsage] queue full (${this.maxQueue}); dropping a completed call`, null, { tool }, 'ToolUsage');
            return;
        }

        const timestamp = ts || new Date(this.now()).toISOString();
        this.queue.push({
            kind: 'call',
            ts: timestamp,
            day: timestamp.slice(0, 10),
            tool,
            ok: ok === true,
            duration_ms: Math.max(0, Math.round(duration_ms)),
            client: optionalString(client),
            session: optionalString(session),
            error: ok === true ? null : failureText(error),
        });
        this.scheduleDrain();
    }

    scheduleDrain() {
        if (this.draining) return;
        this.draining = this.drain().finally(() => {
            this.draining = null;
            if (this.queue.length > 0) this.scheduleDrain();
        });
    }

    async drain() {
        while (this.queue.length > 0) {
            const row = this.queue.shift();
            try {
                await this.db.insert(row, { prefix: 'call' });
            } catch (err) {
                this.writeFailures++;
                this.logWriteFailure(`write for ${row.tool}`, err, row.tool);
            }
        }
    }

    async flush() {
        while (this.draining || this.queue.length > 0) {
            if (!this.draining) this.scheduleDrain();
            await this.draining;
        }
    }

    prune() {
        const run = async () => {
            const cutoff = this.now() - this.retentionDays * DAY_MS;
            const docs = await this.db.allSnapshotDocs();
            const expired = docs.filter(doc => doc.kind === 'call' && Date.parse(doc.ts) < cutoff);
            let deleted = 0;
            for (const doc of expired) {
                try {
                    await this.db.delete(doc._id);
                    deleted++;
                } catch (err) {
                    this.logWriteFailure(`pruning ${doc._id}`, err, doc.tool);
                }
            }
            return deleted;
        };
        this.maintenance = this.maintenance.then(run, run);
        return this.maintenance;
    }

    async stats({ days = null, tool = null, client = null } = {}) {
        if (days !== null) positiveInt(days, null, 'days');
        await this.flush();
        await this.maintenance;
        const cutoff = days === null ? null : this.now() - days * DAY_MS;
        const docs = await this.db.allSnapshotDocs();
        const tools = new Map();
        const clients = new Map();
        const daily = new Map();
        let calls = 0;
        let errors = 0;

        for (const row of docs) {
            if (row.kind !== 'call') continue;
            if (cutoff !== null && Date.parse(row.ts) < cutoff) continue;
            if (tool !== null && row.tool !== tool) continue;
            if (client !== null && row.client !== client) continue;

            calls++;
            if (!row.ok) errors++;
            const toolKey = row.tool;
            if (!tools.has(toolKey)) tools.set(toolKey, emptyBucket());
            addToBucket(tools.get(toolKey), row);

            const clientKey = row.client ?? '(unknown)';
            if (!clients.has(clientKey)) clients.set(clientKey, emptyBucket());
            addToBucket(clients.get(clientKey), row);

            const dailyKey = `${row.day}\0${row.tool}`;
            if (!daily.has(dailyKey)) daily.set(dailyKey, { day: row.day, tool: row.tool, ...emptyBucket() });
            addToBucket(daily.get(dailyKey), row);
        }

        return {
            from: cutoff === null ? null : new Date(cutoff).toISOString(),
            retention_days: this.retentionDays,
            calls,
            errors,
            tools: [...tools.entries()]
                .map(([name, bucket]) => ({ tool: name, ...publicBucket(bucket) }))
                .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool)),
            clients: [...clients.entries()]
                .map(([name, bucket]) => ({ client: name === '(unknown)' ? null : name, ...publicBucket(bucket) }))
                .sort((a, b) => b.calls - a.calls || String(a.client).localeCompare(String(b.client))),
            daily: [...daily.values()]
                .map(row => ({ ...row, ...publicBucket(row) }))
                .sort((a, b) => b.day.localeCompare(a.day) || b.calls - a.calls || a.tool.localeCompare(b.tool)),
            recorder: {
                queued: this.queue.length,
                dropped: this.dropped,
                write_failures: this.writeFailures,
            },
        };
    }

    async close() {
        if (this.closed) return;
        this.closed = true;
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        await this.flush();
        await this.maintenance;
        await this.db.flush();
    }
}

export async function createToolUsageRecorder({
    serviceUrl,
    dbName = 'tool_usage',
    db = null,
    logger,
    maxQueue,
    retentionDays,
    maintenanceIntervalMinutes,
    now,
}) {
    let handle = db;
    if (!handle) {
        if (!serviceUrl) throw new Error('tool-usage: no ndb service URL — set config.ndb.serviceUrl (agents.tool-usage.ndbUrl overrides)');
        if (!dbName) throw new Error('tool-usage: no database name — set config.ndb.dbs.tool_usage (agents.tool-usage.dbName overrides)');
        const client = createNdbClient(serviceUrl);
        const health = await client.health();
        if (!health?.ok) throw new Error(`tool-usage: ndb serve at ${serviceUrl} reported unhealthy: ${JSON.stringify(health)}`);
        const mounted = health.dbs || [];
        if (!mounted.includes(dbName)) {
            throw new Error(`tool-usage: database "${dbName}" is not mounted in ndb serve at ${serviceUrl} (mounted: ${mounted.length ? mounted.join(', ') : 'none'})`);
        }
        handle = client.db(dbName);
    }

    for (const field of ['kind', 'day', 'tool', 'client']) await handle.createIndex(field);
    const recorder = new ToolUsageRecorder({ db: handle, logger, maxQueue, retentionDays, maintenanceIntervalMinutes, now });
    await recorder.start();
    return recorder;
}
