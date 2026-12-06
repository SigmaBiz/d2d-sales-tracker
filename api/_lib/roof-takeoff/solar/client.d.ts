import type { LatLng } from '../types.js';
export type Raster = {
    /** Band-interleaved samples (bands=3 → r,g,b,r,g,b,…). */
    data: Float32Array;
    width: number;
    height: number;
    resXm: number;
    resYm: number;
    /** Top-left corner in the file's CRS units ([lng, lat] for EPSG:4326, metres otherwise). */
    origin: [number, number];
    epsg: number | null;
    nodata: number | null;
    bands: number;
};
export type InsightsResponse = any;
export type LayersResponse = {
    dsmUrl: string;
    maskUrl: string;
    rgbUrl: string;
    imageryDate: any;
    imageryQuality: string;
};
export interface SolarClient {
    /** locationType: Google's precision — only ROOFTOP is trusted to sit on the house. */
    geocode(address: string): Promise<{
        location: LatLng;
        formatted: string;
        locationType?: string;
    }>;
    buildingInsights(loc: LatLng): Promise<InsightsResponse>;
    dataLayers(loc: LatLng): Promise<LayersResponse>;
    fetchRaster(url: string): Promise<Raster>;
}
export declare class SolarError extends Error {
    code: string;
    status?: number | undefined;
    constructor(code: string, message: string, status?: number | undefined);
}
export declare function liveClient(apiKey: string, fetchImpl?: typeof fetch): SolarClient;
