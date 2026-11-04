/**
 * Stable names used by the queue layer.
 *
 * The job name is intentionally versionable (`notification.deliver`) so a
 * future payload/schema change can be rolled out without guessing what an old
 * job in Redis expects.
 */
export const NOTIFICATION_JOB_NAME = 'notification.deliver';

/**
 * Name of the explicit dead-letter queue. It is intentionally separate from
 * the notification queue so operators can inspect/replay failures without
 * accidentally making the worker consume them again.
 */
export const DEAD_LETTER_JOB_NAME = 'notification.dead-letter';

/**
 * Injection token for the channel delivery port.
 *
 * Consumers depend on this token, never on a concrete provider adapter.
 */
export const CHANNEL_DELIVERY_HANDLER = Symbol('CHANNEL_DELIVERY_HANDLER');
