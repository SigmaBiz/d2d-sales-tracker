/** Public types of the roof-takeoff engine. Internal math is metres; everything here is feet / squares / sqft. */
export type LatLng = {
    lat: number;
    lng: number;
};
export type TakeoffInput = {
    lat?: number;
    lng?: number;
    address?: string;
    knockId?: string;
};
export type Grade = 'GREEN' | 'YELLOW' | 'RED';
export type Confidence = {
    grade: Grade;
    reasons: string[];
    metrics: Record<string, number>;
};
/** Linear items in decimal feet. */
export type LineItems = {
    ridge: number;
    hip: number;
    valley: number;
    eave: number;
    rake: number;
    perimeter: number;
};
export type StructureSheet = {
    id: number;
    squares: number;
    pitch: string;
    pitchBands: {
        pitch: string;
        sqft: number;
    }[];
    lines: LineItems | null;
    facets: number;
    flatSqft: number;
    footprintSqft: number;
    warnings: string[];
};
/** The Google Solar `buildingInsights` tier — squares + pitch, validated independently of the fit. */
export type SquaresTier = {
    squares: number;
    pitch: string;
    facets: number;
    imageryDate: string;
    imageryQuality: string;
    center: LatLng;
    areaM2: number;
};
export type TakeoffResult = {
    engineVersion: string;
    input: TakeoffInput;
    /** distanceM: from the located point to the measured building. locatedBy: which input placed the point. */
    building: {
        center: LatLng;
        distanceM: number;
        locatedBy: 'address' | 'pin';
    };
    solar: SquaresTier;
    structures: StructureSheet[];
    totals: StructureSheet;
    confidence: Confidence;
    overlayPng?: Buffer;
    timingMs: number;
};
