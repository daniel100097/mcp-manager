import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";

export function rateLimiter(points: number, duration = 60) {
    return new RateLimiterMemory({ points, duration });
}

/** Seconds until the next attempt is allowed, or null if this one went through. */
export async function consume(limiter: RateLimiterMemory, key: string | number): Promise<number | null> {
    try {
        await limiter.consume(key);
        return null;
    } catch (error) {
        if (!(error instanceof RateLimiterRes)) throw error;
        return Math.max(1, Math.ceil(error.msBeforeNext / 1000));
    }
}
