import { NotificationStatus } from './notifications.enums.js';

export interface DeliveryStatusView {
  status: NotificationStatus;
}

/**
 * Rolls independent channel delivery states up into one notification state.
 *
 * In-flight states win over terminal ones: a notification is not `SENT` or
 * `FAILED` while another channel is still queued or being processed. The
 * worker and the retry endpoint both use this function so the two paths can
 * never disagree.
 */
export function deriveNotificationStatus(
  deliveries: readonly DeliveryStatusView[],
): NotificationStatus {
  if (deliveries.length === 0) {
    return NotificationStatus.PENDING;
  }

  const statuses = deliveries.map((delivery) => delivery.status);

  if (statuses.some((status) => status === NotificationStatus.PROCESSING)) {
    return NotificationStatus.PROCESSING;
  }

  if (statuses.some((status) => status === NotificationStatus.PENDING)) {
    return NotificationStatus.PENDING;
  }

  if (statuses.some((status) => status === NotificationStatus.QUEUED)) {
    return NotificationStatus.QUEUED;
  }

  if (statuses.every((status) => status === NotificationStatus.DELIVERED)) {
    return NotificationStatus.DELIVERED;
  }

  if (statuses.some((status) => status === NotificationStatus.FAILED)) {
    return NotificationStatus.FAILED;
  }

  if (statuses.every((status) => status === NotificationStatus.CANCELLED)) {
    return NotificationStatus.CANCELLED;
  }

  if (statuses.every((status) => status === NotificationStatus.SUPPRESSED)) {
    return NotificationStatus.SUPPRESSED;
  }

  if (statuses.some((status) => status === NotificationStatus.SENT)) {
    return NotificationStatus.SENT;
  }

  return NotificationStatus.PENDING;
}
