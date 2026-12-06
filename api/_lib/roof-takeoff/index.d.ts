/**
 * Public entry point — what the D2D server bundle (`npm run vendor`) exposes. Returns the plain TakeoffResult:
 * the per-structure fit internals (renders, masks, rasters) are dropped so the result is small enough to store.
 */
import { SolarError, type SolarClient } from './solar/client.js';
import type { TakeoffInput, TakeoffResult } from './types.js';
export type * from './types.js';
export type { SolarClient } from './solar/client.js';
export { SolarError };
export declare const ENGINE_VERSION: string;
export type TakeoffSource = {
    apiKey: string;
    fetchImpl?: typeof fetch;
} | {
    solar: SolarClient;
};
export declare function takeoff(input: TakeoffInput, source: TakeoffSource, opts?: {
    maxMs?: number;
}): Promise<TakeoffResult>;
