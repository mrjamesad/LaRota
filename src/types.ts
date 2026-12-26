import type { SimplificationLadder } from './simplify';
import type { TravelMode } from './travel';
import type { PacingCurve } from './pacing';

export interface GeoPoint {
  instant: Date;
  latitude: number;
  longitude: number;
  recordedDate?: string;
  timeZoneMissing?: boolean;
  mode?: TravelMode;
  /** Set when this moment came from a social export rather than the Timeline. */
  share?: 'instagram';
}

export interface MonthOption {
  key: string;
  label: string;
}

export interface WorldPoint {
  x: number;
  y: number;
}

export interface Viewport {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  zoom: number;
}

export type CameraMovement = 'fixed' | 'steady' | 'dynamic';

export interface CameraFrame {
  centerX: number;
  centerY: number;
  spanY: number;
  zoom: number;
}

export interface CameraTrack {
  frames: CameraFrame[];
  aspect: number;
}

export interface TimelineFrame {
  journeyProgress: number;
  outroProgress: number;
}

export interface PreparedJourney {
  points: GeoPoint[];
  worldPoints: WorldPoint[];
  overviewRouteSegments: WorldPoint[][];
  cumulativeDistanceKm: number[];
  totalDistanceKm: number;
  pacing: PacingCurve;
  simplification: SimplificationLadder;
  cameraTrack: CameraTrack;
  overviewViewport: Viewport;
  /** Zoom levels the basemap steps out by, so long histories stay downloadable. */
  mapDetailReduction: number;
  tiles: Map<string, HTMLImageElement>;
}
