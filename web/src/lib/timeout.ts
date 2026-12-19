export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

/**
 * Wrap a promise-producing operation with a timeout.
 *
 * Accepts either a plain `Promise<T>` (backward-compatible) or a function
 * `(signal: AbortSignal) => Promise<T>` that receives an `AbortSignal` which
 * is aborted when the deadline fires, allowing the wrapped operation to cancel
 * in-flight I/O (e.g. `fetch`, database queries).
 *
 * @param input - A plain promise or an AbortSignal-aware function.
 * @param timeoutMs - Timeout duration in milliseconds.
 * @param errorMessage - Custom error message for the timeout case (only used
 *   when `input` is a plain promise).
 * @returns A promise that resolves on success or rejects with `TimeoutError`
 *   on deadline expiry.
 *
 * @example Plain promise (existing callers)
 * ```ts
 * const result = await withTimeout(Promise.resolve('value'), 1000);
 * ```
 *
 * @example AbortSignal-aware (new callers)
 * ```ts
 * const result = await withTimeout(
 *   (signal) => fetch(url, { signal }),
 *   3000,
 * );
 * // If the timeout fires, the `fetch` call is aborted.
 * ```
 */
export async function withTimeout<T>(
  input: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  timeoutMs: number,
  errorMessage?: string
): Promise<T> {
  if (typeof input === 'function') {
    // --- AbortSignal-aware path ---
    const fn = input;
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
        reject(
          new TimeoutError(
            errorMessage || `Operation timed out after ${timeoutMs}ms`
          )
        );
      }, timeoutMs);

      Promise.resolve()
        .then(() => fn(controller.signal))
        .then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (error) => {
            clearTimeout(timer);
            if (error.name === 'AbortError') {
              reject(
                new TimeoutError(
                  errorMessage || `Operation timed out after ${timeoutMs}ms`
                )
              );
            } else {
              reject(error);
            }
          }
        );
    });
  }

  // --- Plain promise path (backward compatible) ---
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new TimeoutError(errorMessage || `Operation timed out after ${timeoutMs}ms`)
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([input, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
