import type { Consumer, RegisterConsumerOptions, RegisteredConsumer } from "./types";

export interface ConsumerRegistrationOptions extends RegisterConsumerOptions {
  name?: string;
}

/** eventType → registered consumers. Multiple consumers may subscribe to the same event type. */
const consumers = new Map<string, RegisteredConsumer<unknown>[]>();

const NON_IDENTIFYING_NAMES = ["", "anonymous", "spy", "mockConstructor", "Mock"];

/**
 * Registers a consumer handler for an event type.
 *
 * Registration behavior:
 * - Supports multiple distinct consumers subscribing to the same event type.
 * - Accepts `(eventType, handler, id | options)` or `(eventType, id, handler)`.
 * - Idempotent: Re-registering the same handler function instance (or same ID
 *   with the same handler) is a no-op and does not duplicate dispatch.
 * - Conflict detection at startup: If a consumer with the same ID or name is
 *   already registered for this event type with a conflicting (different)
 *   handler function, an Error is thrown to catch misconfiguration early.
 * - Unnamed handlers get a deterministic fallback ID (`consumer#<n>`), which
 *   keys their per-consumer delivery state.
 */
export function registerConsumer<TPayload = unknown>(
  eventType: string,
  consumer: Consumer<TPayload>,
  idOrOptions?: string | ConsumerRegistrationOptions,
): void;
export function registerConsumer<TPayload = unknown>(
  eventType: string,
  consumerId: string,
  consumer: Consumer<TPayload>,
): void;
export function registerConsumer<TPayload = unknown>(
  eventType: string,
  consumerOrId: Consumer<TPayload> | string,
  third?: Consumer<TPayload> | string | ConsumerRegistrationOptions,
): void {
  let rawId: string | undefined;
  let handler: Consumer<unknown>;
  if (typeof consumerOrId === "string") {
    rawId = consumerOrId;
    handler = third as Consumer<unknown>;
  } else {
    handler = consumerOrId as Consumer<unknown>;
    const opts = third as string | ConsumerRegistrationOptions | undefined;
    rawId = typeof opts === "string" ? opts : opts?.id ?? opts?.name;
  }
  if (typeof handler !== "function") {
    throw new Error(`Consumer handler for event type "${eventType}" must be a function`);
  }

  const list = consumers.get(eventType) ?? [];

  let explicitId: string | undefined;
  if (rawId !== undefined) {
    explicitId = rawId.trim();
    if (!explicitId) {
      throw new Error(`Consumer id for event type "${eventType}" must be a non-empty string`);
    }
  }

  // Infer ID from function name if meaningful (exclude anonymous/spy/mock names)
  const fnName = handler.name?.trim() ?? "";
  const inferredId = NON_IDENTIFYING_NAMES.includes(fnName) ? undefined : fnName;
  const consumerId = explicitId ?? inferredId;

  // Same handler already registered: idempotent unless the IDs conflict.
  const existingByHandler = list.find((entry) => entry.handler === handler);
  if (existingByHandler) {
    if (explicitId && existingByHandler.id !== explicitId) {
      throw new Error(
        `Consumer handler already registered for event type "${eventType}" under ID "${existingByHandler.id}", cannot re-register under conflicting ID "${explicitId}"`,
      );
    }
    return;
  }

  if (consumerId && list.some((entry) => entry.id === consumerId)) {
    throw new Error(
      `Consumer "${consumerId}" already registered for event type "${eventType}" with a conflicting handler`,
    );
  }

  let id = consumerId;
  if (!id) {
    let n = list.length;
    while (list.some((entry) => entry.id === `consumer#${n}`)) n += 1;
    id = `consumer#${n}`;
  }

  list.push({ id, handler });
  consumers.set(eventType, list);
}

export function getRegisteredConsumers(eventType: string): RegisteredConsumer<unknown>[] {
  return consumers.get(eventType) ?? [];
}

export function getConsumers(eventType: string): Consumer<unknown>[] {
  return getRegisteredConsumers(eventType).map((entry) => entry.handler);
}

/** Test-only: clears the registry between test files. */
export function __resetRegistryForTests(): void {
  consumers.clear();
}
