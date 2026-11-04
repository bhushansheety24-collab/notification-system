import { randomUUID } from 'node:crypto';
import type {
  DeadLetterJob,
  Notification,
  NotificationAttempt,
  NotificationDelivery,
} from '../../src/generated/prisma/client.js';
import {
  AttemptStatus,
  NotificationChannel,
  NotificationPriority,
  NotificationStatus,
} from '../../src/generated/prisma/enums.js';

interface UniqueWhere {
  id?: string;
  userId_idempotencyKey?: {
    userId: string;
    idempotencyKey: string;
  };
}

interface FindUniqueArgs {
  where: UniqueWhere;
  include?: { deliveries?: unknown };
}

interface FindManyArgs {
  where?: {
    status?: NotificationStatus;
    userId?: string;
  };
  include?: { deliveries?: unknown };
  take?: number;
  cursor?: { id: string };
}

interface CreateArgs {
  data: {
    userId: string;
    eventType: string;
    priority?: NotificationPriority;
    idempotencyKey: string;
    idempotencyRequestHash?: string | null;
    payload: unknown;
    deliveries: {
      create: Array<{
        channel: NotificationChannel;
        status?: NotificationStatus;
      }>;
    };
  };
  include?: { deliveries?: unknown };
}

interface UpdateArgs {
  where: { id: string };
  data: { status: NotificationStatus };
  include?: { deliveries?: unknown };
}

interface UpdateManyArgs {
  where: { id: { in: string[] }; status?: NotificationStatus };
  data: { status: NotificationStatus };
}

interface NotificationUpdateManyArgs {
  where: { id: string; status?: NotificationStatus };
  data: { status: NotificationStatus };
}

interface DeliveryFindUniqueArgs {
  where: { id: string };
  include?: {
    notification?:
      | boolean
      | { include?: { user?: boolean } };
  };
}

interface DeliveryFindManyArgs {
  where?: {
    notificationId?: string;
    id?: { in: string[] };
    status?: NotificationStatus;
  };
  select?: { status?: boolean };
}

interface DeliveryUpdateArgs {
  where: { id: string };
  data: { status: NotificationStatus };
}

interface AttemptCountArgs {
  where?: { deliveryId?: string };
}

interface AttemptCreateArgs {
  data: {
    deliveryId: string;
    provider: string;
    attemptNumber: number;
    status?: AttemptStatus;
    errorMessage?: string | null;
    providerMessageId?: string | null;
  };
}

interface AttemptFindManyArgs {
  where?: {
    delivery?: {
      notificationId?: string;
    };
  };
  take?: number;
  cursor?: { id: string };
}

interface SeedNotificationInput {
  userId: string;
  idempotencyKey: string;
  eventType?: string;
  priority?: NotificationPriority;
  status?: NotificationStatus;
  payload?: Record<string, unknown>;
  channels?: Array<{
    channel: NotificationChannel;
    status?: NotificationStatus;
  }>;
}

interface SeedAttemptInput {
  provider: string;
  attemptNumber: number;
  status?: AttemptStatus;
  errorMessage?: string | null;
}

/**
 * Small in-memory stand-in for the Prisma delegates used by
 * `NotificationsService`.
 *
 * It deliberately implements only the query shapes the service uses. That
 * keeps the API suite hermetic while still exercising the real controller,
 * validation pipe, exception filter and service logic.
 */
export class FakePrisma {
  users: Array<{ id: string; deviceTokens?: Array<{ token: string }> }> = [];

  notifications: Notification[] = [];

  deliveries: NotificationDelivery[] = [];

  attempts: NotificationAttempt[] = [];

  deadLetterJobs: DeadLetterJob[] = [];

  private clock = Date.parse('2026-01-01T00:00:00.000Z');

  user = {
    findUnique: async (args: { where: { id: string } }) =>
      this.users.find((user) => user.id === args.where.id) ?? null,
  };

  notification = {
    findUnique: async (args: FindUniqueArgs) => {
      const notification = this.findNotification(args.where);
      return notification
        ? this.withDeliveries(notification, args.include)
        : null;
    },

    findMany: async (args: FindManyArgs) => {
      const where = args.where ?? {};
      let rows = this.notifications.filter(
        (notification) =>
          (where.status === undefined ||
            notification.status === where.status) &&
          (where.userId === undefined ||
            notification.userId === where.userId),
      );

      rows = [...rows].sort(
        (left, right) =>
          right.createdAt.getTime() - left.createdAt.getTime() ||
          right.id.localeCompare(left.id),
      );

      if (args.cursor) {
        const cursorId = args.cursor.id;
        const index = rows.findIndex(
          (notification) => notification.id === cursorId,
        );
        rows = index >= 0 ? rows.slice(index + 1) : [];
      }

      if (args.take !== undefined) {
        rows = rows.slice(0, args.take);
      }

      return rows.map((notification) =>
        this.withDeliveries(notification, args.include),
      );
    },

    create: async (args: CreateArgs) => {
      const { data } = args;
      const duplicate = this.notifications.some(
        (notification) =>
          notification.userId === data.userId &&
          notification.idempotencyKey === data.idempotencyKey,
      );

      if (duplicate) {
        throw Object.assign(
          new Error('Unique constraint failed on (user_id, idempotency_key)'),
          { code: 'P2002' },
        );
      }

      const now = this.nextDate();
      const notification: Notification = {
        id: this.nextId(),
        userId: data.userId,
        eventType: data.eventType,
        status: NotificationStatus.PENDING,
        priority: data.priority ?? NotificationPriority.NORMAL,
        idempotencyKey: data.idempotencyKey,
        idempotencyRequestHash:
          (data.idempotencyRequestHash as string | null | undefined) ?? null,
        payload: data.payload as Notification['payload'],
        createdAt: now,
        updatedAt: now,
      };

      this.notifications.push(notification);

      for (const item of data.deliveries.create) {
        this.deliveries.push({
          id: this.nextId(),
          notificationId: notification.id,
          channel: item.channel,
          status: item.status ?? NotificationStatus.PENDING,
          createdAt: now,
          updatedAt: now,
        });
      }

      return this.withDeliveries(notification, args.include);
    },

    update: async (args: UpdateArgs) => {
      const index = this.notifications.findIndex(
        (notification) => notification.id === args.where.id,
      );

      if (index < 0) {
        throw new Error(`Notification ${args.where.id} was not found`);
      }

      const updated: Notification = {
        ...this.notifications[index],
        status: args.data.status,
        updatedAt: this.nextDate(),
      };

      this.notifications[index] = updated;

      return this.withDeliveries(updated, args.include);
    },

    updateMany: async (args: NotificationUpdateManyArgs) => {
      const now = this.nextDate();
      let count = 0;

      this.notifications = this.notifications.map((notification) => {
        if (
          notification.id !== args.where.id ||
          (args.where.status !== undefined &&
            notification.status !== args.where.status)
        ) {
          return notification;
        }

        count += 1;
        return {
          ...notification,
          status: args.data.status,
          updatedAt: now,
        };
      });

      return { count };
    },
  };

  notificationDelivery = {
    findUnique: async (args: DeliveryFindUniqueArgs) => {
      const delivery = this.deliveries.find(
        (candidate) => candidate.id === args.where.id,
      );

      if (!delivery) {
        return null;
      }

      const result: Record<string, unknown> = { ...delivery };

      if (args.include?.notification) {
        const notification = this.notifications.find(
          (candidate) => candidate.id === delivery.notificationId,
        );

        if (notification) {
          const resultNotification: Record<string, unknown> = {
            ...notification,
          };

          const includeUser =
            typeof args.include.notification === 'object' &&
            args.include.notification?.include?.user;

          if (includeUser) {
            const user = this.users.find(
              (candidate) => candidate.id === notification.userId,
            );

            resultNotification.user = user
              ? {
                  ...user,
                  email: `${user.id}@example.com`,
                  deviceTokens: user.deviceTokens ?? [],
                }
              : {
                  id: notification.userId,
                  email: `${notification.userId}@example.com`,
                  deviceTokens: [],
                };
          }

          result.notification = resultNotification;
        } else {
          result.notification = undefined;
        }
      }

      return result;
    },

    findMany: async (args: DeliveryFindManyArgs) => {
      const where = args.where ?? {};
      const ids = where.id?.in ? new Set(where.id.in) : undefined;

      const rows = this.deliveries.filter(
        (delivery) =>
          (where.notificationId === undefined ||
            delivery.notificationId === where.notificationId) &&
          (where.status === undefined || delivery.status === where.status) &&
          (ids === undefined || ids.has(delivery.id)),
      );

      if (args.select?.status) {
        return rows.map((delivery) => ({ status: delivery.status }));
      }

      return rows.map((delivery) => ({ ...delivery }));
    },

    update: async (args: DeliveryUpdateArgs) => {
      const index = this.deliveries.findIndex(
        (delivery) => delivery.id === args.where.id,
      );

      if (index < 0) {
        throw new Error(`Delivery ${args.where.id} was not found`);
      }

      const updated: NotificationDelivery = {
        ...this.deliveries[index],
        status: args.data.status,
        updatedAt: this.nextDate(),
      };

      this.deliveries[index] = updated;

      return { ...updated };
    },

    updateMany: async (args: UpdateManyArgs) => {
      const ids = new Set(args.where.id.in);
      const now = this.nextDate();
      let count = 0;

      this.deliveries = this.deliveries.map((delivery) => {
        if (
          !ids.has(delivery.id) ||
          (args.where.status !== undefined &&
            delivery.status !== args.where.status)
        ) {
          return delivery;
        }

        count += 1;
        return {
          ...delivery,
          status: args.data.status,
          updatedAt: now,
        };
      });

      return { count };
    },
  };

  notificationAttempt = {
    count: async (args: AttemptCountArgs) =>
      this.attempts.filter(
        (attempt) =>
          args.where?.deliveryId === undefined ||
          attempt.deliveryId === args.where.deliveryId,
      ).length,

    create: async (args: AttemptCreateArgs) => {
      const duplicate = this.attempts.some(
        (attempt) =>
          attempt.deliveryId === args.data.deliveryId &&
          attempt.attemptNumber === args.data.attemptNumber,
      );

      if (duplicate) {
        throw Object.assign(
          new Error('Unique constraint failed on (delivery_id, attempt_number)'),
          { code: 'P2002' },
        );
      }

      const attempt: NotificationAttempt = {
        id: this.nextId(),
        deliveryId: args.data.deliveryId,
        provider: args.data.provider,
        attemptNumber: args.data.attemptNumber,
        status: args.data.status ?? AttemptStatus.SUCCESS,
        errorMessage: args.data.errorMessage ?? null,
        providerMessageId: args.data.providerMessageId ?? null,
        createdAt: this.nextDate(),
      };

      this.attempts.push(attempt);
      return { ...attempt };
    },

    findMany: async (args: AttemptFindManyArgs) => {
      const notificationId = args.where?.delivery?.notificationId;
      let rows = this.attempts.filter((attempt) => {
        if (!notificationId) {
          return true;
        }

        const delivery = this.deliveries.find(
          (candidate) => candidate.id === attempt.deliveryId,
        );

        return delivery?.notificationId === notificationId;
      });

      rows = [...rows].sort(
        (left, right) =>
          right.createdAt.getTime() - left.createdAt.getTime() ||
          right.id.localeCompare(left.id),
      );

      if (args.cursor) {
        const cursorId = args.cursor.id;
        const index = rows.findIndex((attempt) => attempt.id === cursorId);
        rows = index >= 0 ? rows.slice(index + 1) : [];
      }

      if (args.take !== undefined) {
        rows = rows.slice(0, args.take);
      }

      return rows.map((attempt) => {
        const delivery = this.deliveries.find(
          (candidate) => candidate.id === attempt.deliveryId,
        );

        return {
          ...attempt,
          delivery: {
            channel: delivery?.channel ?? NotificationChannel.EMAIL,
          },
        };
      });
    },
  };

  deadLetterJob = {
    create: async (args: { data: Record<string, unknown> }) => {
      const now = this.nextDate();
      const record: DeadLetterJob = {
        id: this.nextId(),
        notificationId: String(args.data.notificationId),
        deliveryId: String(args.data.deliveryId),
        channel: args.data.channel as DeadLetterJob['channel'],
        jobId: (args.data.jobId as string | null) ?? null,
        attemptsMade: Number(args.data.attemptsMade),
        errorName: (args.data.errorName as string | null) ?? null,
        errorMessage: (args.data.errorMessage as string | null) ?? null,
        failedAt: args.data.failedAt as Date,
        replayedAt: (args.data.replayedAt as Date | null) ?? null,
        createdAt: now,
        updatedAt: now,
      };

      this.deadLetterJobs.push(record);
      return { ...record };
    },

    findUnique: async (args: { where: { id: string } }) =>
      this.deadLetterJobs.find((record) => record.id === args.where.id) ?? null,

    findMany: async (args: {
      where?: {
        notificationId?: string;
        channel?: DeadLetterJob['channel'];
        replayedAt?: null | { not: null };
      };
      take?: number;
      cursor?: { id: string };
    }) => {
      const where = args.where ?? {};
      let rows = this.deadLetterJobs.filter((record) => {
        if (
          where.notificationId !== undefined &&
          record.notificationId !== where.notificationId
        ) {
          return false;
        }

        if (where.channel !== undefined && record.channel !== where.channel) {
          return false;
        }

        if (where.replayedAt === null && record.replayedAt !== null) {
          return false;
        }

        if (
          where.replayedAt &&
          typeof where.replayedAt === 'object' &&
          'not' in where.replayedAt &&
          record.replayedAt === null
        ) {
          return false;
        }

        return true;
      });

      rows = [...rows].sort(
        (left, right) =>
          right.createdAt.getTime() - left.createdAt.getTime() ||
          right.id.localeCompare(left.id),
      );

      if (args.cursor) {
        const index = rows.findIndex(
          (record) => record.id === args.cursor?.id,
        );
        rows = index >= 0 ? rows.slice(index + 1) : [];
      }

      if (args.take !== undefined) {
        rows = rows.slice(0, args.take);
      }

      return rows.map((record) => ({ ...record }));
    },

    update: async (args: {
      where: { id: string };
      data: Record<string, unknown>;
    }) => {
      const index = this.deadLetterJobs.findIndex(
        (record) => record.id === args.where.id,
      );

      if (index < 0) {
        throw new Error(`Dead letter ${args.where.id} was not found`);
      }

      const now = this.nextDate();
      const updated: DeadLetterJob = {
        ...this.deadLetterJobs[index],
        ...(args.data.replayedAt !== undefined
          ? { replayedAt: args.data.replayedAt as Date | null }
          : {}),
        updatedAt: now,
      };

      this.deadLetterJobs[index] = updated;
      return { ...updated };
    },

    updateMany: async (args: {
      where: {
        id?: string;
        deliveryId?: string;
        replayedAt?: null;
      };
      data: Record<string, unknown>;
    }) => {
      const now = this.nextDate();
      let count = 0;

      this.deadLetterJobs = this.deadLetterJobs.map((record) => {
        if (
          (args.where.id !== undefined && record.id !== args.where.id) ||
          (args.where.deliveryId !== undefined &&
            record.deliveryId !== args.where.deliveryId) ||
          (args.where.replayedAt === null && record.replayedAt !== null)
        ) {
          return record;
        }

        count += 1;
        return {
          ...record,
          ...(args.data.replayedAt !== undefined
            ? { replayedAt: args.data.replayedAt as Date | null }
            : {}),
          updatedAt: now,
        };
      });

      return { count };
    },
  };

  async $transaction<T>(callback: (tx: FakePrisma) => Promise<T>): Promise<T> {
    return callback(this);
  }

  reset(): void {
    this.users = [];
    this.notifications = [];
    this.deliveries = [];
    this.attempts = [];
    this.deadLetterJobs = [];
    this.clock = Date.parse('2026-01-01T00:00:00.000Z');
  }

  seedUser(id: string): void {
    if (!this.users.some((user) => user.id === id)) {
      this.users.push({ id });
    }
  }

  seedNotification(input: SeedNotificationInput): Notification {
    const now = this.nextDate();
    const notification: Notification = {
      id: this.nextId(),
      userId: input.userId,
      eventType: input.eventType ?? 'ORDER_CONFIRMED',
      status: input.status ?? NotificationStatus.PENDING,
      priority: input.priority ?? NotificationPriority.NORMAL,
      idempotencyKey: input.idempotencyKey,
      idempotencyRequestHash: null,
      payload: (input.payload ?? {}) as Notification['payload'],
      createdAt: now,
      updatedAt: now,
    };

    this.notifications.push(notification);

    for (const item of input.channels ?? []) {
      this.deliveries.push({
        id: this.nextId(),
        notificationId: notification.id,
        channel: item.channel,
        status: item.status ?? NotificationStatus.PENDING,
        createdAt: now,
        updatedAt: now,
      });
    }

    return notification;
  }

  addAttempt(
    deliveryId: string,
    input: SeedAttemptInput,
  ): NotificationAttempt {
    const attempt: NotificationAttempt = {
      id: this.nextId(),
      deliveryId,
      provider: input.provider,
      attemptNumber: input.attemptNumber,
      status: input.status ?? AttemptStatus.SUCCESS,
      errorMessage: input.errorMessage ?? null,
      providerMessageId: null,
      createdAt: this.nextDate(),
    };

    this.attempts.push(attempt);
    return attempt;
  }

  private findNotification(where: UniqueWhere): Notification | undefined {
    if (where.id) {
      return this.notifications.find(
        (notification) => notification.id === where.id,
      );
    }

    const key = where.userId_idempotencyKey;
    if (!key) {
      return undefined;
    }

    return this.notifications.find(
      (notification) =>
        notification.userId === key.userId &&
        notification.idempotencyKey === key.idempotencyKey,
    );
  }

  private withDeliveries(
    notification: Notification,
    include?: { deliveries?: unknown },
  ): Record<string, unknown> {
    const result: Record<string, unknown> = { ...notification };

    if (include?.deliveries) {
      result.deliveries = this.deliveries
        .filter(
          (delivery) => delivery.notificationId === notification.id,
        )
        .sort((left, right) => left.channel.localeCompare(right.channel))
        .map((delivery) => ({ ...delivery }));
    }

    return result;
  }

  private nextId(): string {
    return randomUUID();
  }

  private nextDate(): Date {
    this.clock += 1;
    return new Date(this.clock);
  }
}
