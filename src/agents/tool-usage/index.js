import { getLogger } from '../../utils/logger.js';
import { createToolUsageRecorder } from '../../lib/tool-usage.js';

const logger = getLogger();

export async function init(context) {
    const config = context.config?.agents?.['tool-usage'] || {};
    const recorder = await createToolUsageRecorder({
        serviceUrl: config.ndbUrl || context.config?.ndb?.serviceUrl,
        dbName: config.dbName || context.config?.ndb?.dbs?.tool_usage || 'tool_usage',
        logger,
        maxQueue: config.maxQueue,
        retentionDays: config.retentionDays,
        maintenanceIntervalMinutes: config.maintenanceIntervalMinutes,
    });
    (context.global || context).toolUsageRecorder = recorder;
    return { recorder };
}

export async function tool_usage_stats(args, context) {
    const recorder = context.toolUsageRecorder;
    if (!recorder) throw new Error('tool-usage: recorder not initialized');
    const stats = await recorder.stats(args || {});
    return { content: [{ type: 'text', text: JSON.stringify(stats, null, 2) }] };
}
