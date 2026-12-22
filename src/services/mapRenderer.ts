// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * MapLibre GL JS globe renderer.
 *
 * Wraps MapLibre with globe projection, NASA GIBS Blue Marble + Black Marble
 * raster tile sources, day/night custom layer, and vector labels/boundaries.
 */

// Namespace import, not a default one: MapLibre 6 is ESM-only and ships no
// default export, so `import maplibregl from` resolves to `undefined` and
// every `new maplibregl.Map(...)` below fails at construction rather than
// at build time. Through `utils/maplibre`, which points the library at its
// bundled worker — without it every GeoJSON and vector source on this globe
// silently fails to load.
import * as maplibregl from '../utils/maplibre'
import 'maplibre-gl/dist/maplibre-gl.css'

import type { Map as MaplibreMap, StyleSpecification, CustomLayerInterface, VisibilitySpecification } from 'maplibre-gl'
import { createEarthTileLayer, computeSunLightPosition, type EarthTileLayerControl } from './earthTileLayer'
import type { VolumeFrameResult, VolumeState } from './earthTileLayer'
import type { VolumeFrameSource } from './volumeAtlas'
import type { VolumeReadout, VolumeReadoutResult, VolumeSpec } from './volumePass'
import { VOLUME_WHOLE_GLOBE_DEG } from '../types/volume-layout'
import { volumeViewFor, type VolumeView } from './volumeView'
import { isEarthBody } from './datasetOverlayOptions'
import type {
  Dataset,
  DatasetOverlayOptions,
  GlobeRenderer,
  MapViewContext,
  VideoTextureHandle,
} from '../types'
import { setDatasetCreditsSource } from '../ui/creditsPanel'
import { getSharedLumaSampler, type LumaSnapshot } from './glLumaSampler'
import { DEFAULT_DISPLAY, type ColorScaleDisplay } from './colorScaleDisplay'
import { contourSetToGeoJson, type ContourLevel } from './datasetContours'
import { boundsRing, greatCirclePath, type TransectEndpoints } from './datasetStats'
import type { ColorScale } from '../types/color-scale'
import {
  probeDatasetValue,
  type ProbeReading,
  type ProbeSource,
} from './datasetProbe'
import { getSunPosition } from '../utils/time'
import { logger } from '../utils/logger'
import { t } from '../i18n'
import { isMobile } from '../utils/deviceCapability'
import { preloadLowZoomTiles } from './tilePreloader'
import { emitCameraSettled, emit, reportError } from '../analytics'

/** Screen-space slack, in CSS pixels, for the "is the pointer on the
 *  sphere?" round-trip test. Generous enough to survive projection
 *  rounding at the limb, tight enough to exclude the empty corners. */
const ON_GLOBE_TOLERANCE_PX = 2

// --- Tauri desktop: route tiles through Rust cache via IPC ---
const IS_TAURI = !!(window as any).__TAURI__

// Lazy-load the public invoke API instead of using __TAURI_INTERNALS__
const tauriInvokeReady: Promise<((cmd: string, args: Record<string, unknown>) => Promise<unknown>) | null> = IS_TAURI
  ? import('@tauri-apps/api/core').then(m => m.invoke as (cmd: string, args: Record<string, unknown>) => Promise<unknown>)
    .catch(() => null)
  : Promise.resolve(null)

/** On web, returns the template unchanged. On Tauri, swaps to tauritile:// protocol. */
function getTileUrls(template: string): string[] {
  if (IS_TAURI) {
    return [template.replace('/api/tile/', 'tauritile://')]
  }
  return [template]
}

if (IS_TAURI) {
  // Register the protocol immediately — the invoke function is resolved
  // lazily inside the handler (tiles aren't requested until the map loads).
  maplibregl.addProtocol('tauritile', async (params: { url: string }) => {
    const invoke = await tauriInvokeReady
    if (!invoke) throw new Error('Tauri invoke not available')
    const tilePath = params.url.replace('tauritile://', '')
    try {
      const b64: string = await invoke('get_tile', { tilePath }) as string
      const binary = atob(b64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i)
      }
      return { data: bytes.buffer }
    } catch (err) {
      logger.warn('[Tiles] IPC error for', tilePath, err)
      reportError('tile', err)
      throw err
    }
  })
  logger.info('[Tiles] Registered tauritile:// protocol for Rust tile cache')
}

// --- GIBS tile endpoints ---
const BLUE_MARBLE_TILES = getTileUrls(
  '/api/tile/BlueMarble_NextGeneration/default/2004-08/GoogleMapsCompatible_Level8/{z}/{y}/{x}.jpg'
)
const BLACK_MARBLE_TILES = getTileUrls(
  '/api/tile/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/{z}/{y}/{x}.png'
)
const GIBS_MAX_ZOOM = 8

// --- Default camera ---
const DEFAULT_CENTER: [number, number] = [-95, 38]
const DEFAULT_ZOOM = 2.3
// Zoom limits: ~0.5 shows the full globe, ~8 is the max detail for GIBS tiles
const MIN_ZOOM = 0.5
const MAX_ZOOM = 8

/** The pitch a volume is seen at (docs/VOLUMETRIC_DATA_PLAN.md Part 4),
 *  and the pitch from which the viewer counts as having tilted already.
 *  MapLibre's own camera moves honour `prefers-reduced-motion`, so the
 *  eases below jump for a viewer who asks. */
const VOLUME_PITCH_DEG = 50
const VOLUME_TILTED_FROM_DEG = 10
/** How far to zoom out from MapLibre's fit, which its globe projection
 *  computes as if the camera were not tilted: at 50° the near corners of
 *  a CONUS box landed 69 px outside a 1280 px canvas, and this brought
 *  them in. */
const VOLUME_PITCH_ZOOM_MARGIN = 0.25
// A box at least `VOLUME_WHOLE_GLOBE_DEG` wide or tall is framed by
// tilting alone: MapLibre fits a hemisphere-sized box by zooming *in* on
// its middle, since the globe's own far side does not constrain the fit.

/** MapLibre's atmosphere glow: full at low zoom, gone by zoom 7. */
const SKY_GLOW = ['interpolate', ['linear'], ['zoom'], 0, 1, 5, 1, 7, 0] as const
// Approximate conversion: Three.js camera.z [1.15, 3.6] → MapLibre zoom [8, 0.5]
// altitude (km) → zoom: Earth radius ≈ 6371 km, each zoom level halves the view
const EARTH_RADIUS_KM = 6371

// --- OpenFreeMap vector tile endpoints (OpenMapTiles schema) ---
const GLYPHS_URL = 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf'

// --- Terrain DEM tile source ---
const TERRAIN_DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'
/** How much the 3D terrain is exaggerated: MapLibre draws it at this,
 *  and the earth layer lifts its effects sphere and a volume's floor by
 *  the same, so the two must never be handed different numbers. */
const TERRAIN_EXAGGERATION = 5

/**
 * Marks a camera move made to keep a panel in step with another
 * (`ViewportManager.syncCameras`), passed as MapLibre's `eventData`,
 * which it copies onto the move's events. Such a move is not a settle.
 */
const CAMERA_SYNC_KEY = 'terravizCameraSync'
export const CAMERA_SYNC_EVENT = Object.freeze({ [CAMERA_SYNC_KEY]: true } as const)

/** Whether a MapLibre event came from a move marked `CAMERA_SYNC_EVENT`. */
function isCameraSync(event: object | undefined): boolean {
  return (event as Record<string, unknown> | undefined)?.[CAMERA_SYNC_KEY] === true
}

/**
 * Marks auto-rotation's own eases, so their events say so whatever else
 * moves the camera meanwhile: a tour's or Orbit's flight while the globe
 * spins is a view someone chose, the spin is not. A panel kept in step
 * carries the mark on (`cameraSyncEventFor`).
 */
const AUTO_ROTATE_KEY = 'terravizAutoRotate'
const AUTO_ROTATE_EVENT = Object.freeze({ [AUTO_ROTATE_KEY]: true } as const)
const SPIN_SYNC_EVENT = Object.freeze({ [CAMERA_SYNC_KEY]: true, [AUTO_ROTATE_KEY]: true } as const)

/** Whether a MapLibre event came from auto-rotation's spin, on this
 *  globe or on the panel it is kept in step with. */
function isAutoRotateMove(event: object | undefined): boolean {
  return (event as Record<string, unknown> | undefined)?.[AUTO_ROTATE_KEY] === true
}

/**
 * The `eventData` for a move that keeps a panel in step with another,
 * given the event of the other's move: the sync mark, and the spin mark
 * when the other was spinning, so neither panel counts the spin as a
 * view someone chose (`MapRenderer.cameraSettles`).
 */
export function cameraSyncEventFor(source?: object): object {
  return isAutoRotateMove(source) ? SPIN_SYNC_EVENT : CAMERA_SYNC_EVENT
}

/**
 * MapLibre projection used by the renderer. The main globe stays on
 * `'globe'` (the default and historical behaviour); the catalog
 * Map view (§6.9) opts into `'mercator'` for a flat world map. Both
 * share the same GIBS raster sources so no new tile fetches are
 * introduced when the second renderer mounts. */
export type MapRendererProjection = 'globe' | 'mercator'

/** Where a readout was taken: under the pointer, or at the center of
 *  the view after a keyboard move (`setLatLngCallbacks`). */
export type ReadoutPlace = 'pointer' | 'center'

/** Keys that only change what another key does: holding one (Shift to
 *  turn or tilt) is not holding a key that moves the camera. */
const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock'])

/** Whether a camera move came from the keyboard: MapLibre's keyboard
 *  handler hands its ease the key's event. */
function isKeyboardMove(event: { originalEvent?: unknown } | undefined): boolean {
  return typeof KeyboardEvent !== 'undefined' && event?.originalEvent instanceof KeyboardEvent
}

/** Whether two views of a volume draw it alike, member by member. */
function sameVolumeView(a: VolumeView, b: VolumeView): boolean {
  const ka = Object.keys(a) as (keyof VolumeView)[]
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k])
}

/** A longitude folded into −180..180. MapLibre's camera center keeps
 *  counting past ±180 as the globe turns (`multiOutput/mirrorState.ts`
 *  folds it the same way), and the readout says east or west by the
 *  sign. 180 stays 180. */
function wrapLongitude(lon: number): number {
  const wrapped = ((((lon + 180) % 360) + 360) % 360) - 180
  return wrapped === -180 ? 180 : wrapped
}

/**
 * Whether a `mousemove` left the pointer where it was: at the place
 * last seen, or, with none seen yet, a mouse event that says it moved
 * nowhere (a browser sends such events under a resting pointer).
 */
function pointerStill(
  e: { point: { x: number; y: number }; originalEvent?: unknown },
  last: { x: number; y: number } | null,
): boolean {
  if (last) return last.x === e.point.x && last.y === e.point.y
  const oe = e.originalEvent
  return typeof MouseEvent !== 'undefined' && oe instanceof MouseEvent && oe.movementX === 0 && oe.movementY === 0
}

/**
 * Style factory. The base style is shared between the two projections;
 * only the `projection.type` differs. Keeping a single factory avoids
 * drift between the day/night layer ordering, the GIBS attribution,
 * and the sky / light defaults across the two surfaces.
 *
 * @param projection — `'globe'` for the main 3D globe, `'mercator'`
 *  for the §6.9 catalog Map view. Defaults to `'globe'` for
 *  backwards-compatible call sites.
 */
function createGlobeStyle(projection: MapRendererProjection = 'globe'): StyleSpecification {
  const initSun = getSunPosition(new Date())
  return {
    version: 8,
    name: 'sos-globe',
    projection: { type: projection },
    glyphs: GLYPHS_URL,
    sources: {
      'blue-marble': {
        type: 'raster',
        tiles: BLUE_MARBLE_TILES,
        tileSize: 256,
        maxzoom: GIBS_MAX_ZOOM,
        attribution: 'NASA Blue Marble',
      },
      'black-marble': {
        type: 'raster',
        tiles: BLACK_MARBLE_TILES,
        tileSize: 256,
        maxzoom: GIBS_MAX_ZOOM,
        attribution: 'NASA Black Marble',
      },
      'openmaptiles': {
        type: 'vector',
        url: 'https://tiles.openfreemap.org/planet',
        attribution: '© OpenMapTiles © OpenStreetMap',
      },
      'terrain-dem': {
        type: 'raster-dem',
        tiles: [TERRAIN_DEM_URL],
        tileSize: 256,
        maxzoom: 14,
        encoding: 'terrarium',
        attribution: 'Mapzen Terrain',
      },
    },
    layers: [
      {
        id: 'background',
        type: 'background',
        paint: { 'background-color': '#000000', 'background-opacity': 0 },
      },
      {
        id: 'black-marble-layer',
        type: 'raster',
        source: 'black-marble',
        paint: { 'raster-opacity': 1 },
      },
      {
        id: 'blue-marble-layer',
        type: 'raster',
        source: 'blue-marble',
        paint: { 'raster-opacity': 1 },
      },
      // --- Vector layers (hidden by default, toggle-able) ---
      {
        id: 'coastline-halo',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'water',
        filter: ['==', 'class', 'ocean'],
        layout: { visibility: 'none' },
        paint: {
          'line-color': 'rgba(0, 0, 0, 0.5)',
          'line-width': ['interpolate', ['linear'], ['zoom'], 0, 2, 5, 4, 8, 5],
        },
      },
      {
        id: 'coastline',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'water',
        filter: ['==', 'class', 'ocean'],
        layout: { visibility: 'none' },
        paint: {
          'line-color': 'rgba(255, 255, 255, 0.7)',
          'line-width': ['interpolate', ['linear'], ['zoom'], 0, 0.6, 5, 1.5, 8, 2],
        },
      },
      {
        id: 'boundaries-halo',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'boundary',
        filter: ['all', ['==', 'admin_level', 2], ['!=', 'maritime', 1]],
        layout: { visibility: 'none' },
        paint: {
          'line-color': 'rgba(0, 0, 0, 0.6)',
          'line-width': ['interpolate', ['linear'], ['zoom'], 0, 2.5, 5, 5, 8, 6],
        },
      },
      {
        id: 'boundaries',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'boundary',
        filter: ['all', ['==', 'admin_level', 2], ['!=', 'maritime', 1]],
        layout: { visibility: 'none' },
        paint: {
          'line-color': 'rgba(255, 255, 255, 0.85)',
          'line-width': ['interpolate', ['linear'], ['zoom'], 0, 0.8, 5, 2, 8, 3],
        },
      },
      {
        id: 'country-labels',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'place',
        filter: ['==', 'class', 'country'],
        layout: {
          visibility: 'none',
          'text-field': '{name:latin}',
          'text-font': ['Open Sans Bold'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 1, 10, 5, 16, 8, 20],
          'text-transform': 'uppercase',
          'text-letter-spacing': 0.1,
          'text-max-width': 8,
          'text-pitch-alignment': 'map',
          'text-rotation-alignment': 'map',
        },
        paint: {
          'text-color': 'rgba(255, 255, 255, 0.85)',
          'text-halo-color': 'rgba(0, 0, 0, 0.7)',
          'text-halo-width': 1.5,
        },
      },
      {
        id: 'city-labels',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'place',
        filter: ['all', ['==', 'class', 'city'], ['>=', 'rank', 1], ['<=', 'rank', 6]],
        layout: {
          visibility: 'none',
          'text-field': '{name:latin}',
          'text-font': ['Open Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 3, 9, 6, 13, 8, 16],
          'text-max-width': 8,
          'text-pitch-alignment': 'map',
          'text-rotation-alignment': 'map',
        },
        paint: {
          'text-color': 'rgba(220, 220, 255, 0.8)',
          'text-halo-color': 'rgba(0, 0, 0, 0.6)',
          'text-halo-width': 1,
        },
      },
      {
        id: 'ocean-labels',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'water_name',
        filter: ['==', '$type', 'Point'],
        layout: {
          visibility: 'none',
          'text-field': '{name:latin}',
          'text-font': ['Open Sans Italic'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 1, 10, 5, 14],
          'text-letter-spacing': 0.2,
          'text-max-width': 10,
          'text-pitch-alignment': 'map',
          'text-rotation-alignment': 'map',
        },
        paint: {
          'text-color': 'rgba(150, 200, 255, 0.6)',
          'text-halo-color': 'rgba(0, 0, 0, 0.5)',
          'text-halo-width': 1,
        },
      },
    ],
    sky: {
      'atmosphere-blend': SKY_GLOW as unknown as number,
    },
    // Initialize light to current sun position so there's no flash of
    // incorrect lighting before the earth tile layer's onAdd fires.
    light: {
      anchor: 'map',
      position: computeSunLightPosition(initSun.lat, initSun.lng),
    },
  }
}

/**
 * Module-level reference to the "active" (primary) MapRenderer instance.
 *
 * In single-viewport mode this is the only renderer. In multi-viewport mode
 * (ViewportManager) this points at whichever panel is currently primary.
 * ViewportManager is responsible for calling setActiveMapRenderer() whenever
 * the primary changes.
 *
 * Used by screenshotService so screenshot consumers (vision flow, feedback
 * form) can drive a proper triggerRepaint + once('render') cycle rather than
 * fighting the WebGL drawing-buffer preservation quirks on their own.
 */
let activeRenderer: MapRenderer | null = null

/** Get the currently active (primary) MapRenderer, if any. */
export function getActiveMapRenderer(): MapRenderer | null {
  return activeRenderer
}

/** Set the active (primary) MapRenderer. Called by ViewportManager. */
export function setActiveMapRenderer(renderer: MapRenderer | null): void {
  activeRenderer = renderer
}

/** Max dimension for a captured screenshot — keeps payload small. */
const SCREENSHOT_MAX_SIZE = 512

/** MapLibre-based globe renderer. */
export class MapRenderer implements GlobeRenderer {
  private map: MaplibreMap | null = null
  /** Detaches the lat/lng pointer handlers, so a second
   *  `setLatLngCallbacks` replaces rather than stacks them. */
  private latLngUnsubscribe: (() => void) | null = null
  /** Puts away a readout of the 3D layer when the volume is set or
   *  dropped (`setLatLngCallbacks`, `setVolume`). */
  private latLngVolumeChanged: (() => void) | null = null
  /** Takes a reading at the center again, from the next frame, when the
   *  volume is drawn differently there with the camera still: a new
   *  timestep, a new opacity, stretch or mode, or terrain turned on or
   *  off, each of which can change the cell read (`addVolumeFrame`,
   *  `setVolumeView`, `toggleTerrain`). */
  private latLngVolumeRedrawn: (() => void) | null = null
  /** Takes a reading again, at the point it was asked for, once the
   *  texels it waited on have landed (`EarthTileLayer.onVolumeReadsLanded`,
   *  Phase 4e-3). */
  private latLngVolumeReadsLanded: (() => void) | null = null
  /** The timestep the volume last completed, so a timestep assembled
   *  again in place is not taken for a new one (`addVolumeFrame`). */
  private lastVolumeStep: number | null | undefined = undefined
  /** The currently displayed dataset frame source, kept so the hover
   *  probe can read one texel out of it. */
  /** Viewing state for data-encoded datasets, re-applied whenever the
   *  earth layer is (re)created so a display chosen before the first
   *  dataset loaded is not lost. */
  private colorScaleDisplay: ColorScaleDisplay = DEFAULT_DISPLAY
  private probeSource: ProbeSource | null = null
  private probeOptions: DatasetOverlayOptions | null = null
  /** 1x1 scratch canvas the probe draws into. Created once; a fresh
   *  canvas per pointer event would allocate on every mouse move. */
  private container: HTMLElement | null = null
  private canvasId: string = 'globe-canvas'
  /** The key hints the canvas and the transect's ends point at. */
  private keyHints: HTMLElement[] = []
  /** Projection requested at init time. Stays `'globe'` for the
   *  main app; the catalog Map view (§6.9) opts into `'mercator'`.
   *  Reported via `getProjection()` so analytics / debug surfaces
   *  can distinguish the two MapRenderer instances when both are
   *  mounted in the same session. */
  private projection: MapRendererProjection = 'globe'
  private autoRotateInterval: number | null = null
  private autoRotating = false
  /** True while a person's press cancels auto-rotate's ease, whose
   *  `moveend` is globe spin and not attention. */
  private cancellingRotation = false
  /** The camera at the last `moveend`, whatever caused it, so a move
   *  that changed nothing is not reported as a settle. */
  private lastRest: string | null = null
  private onAutoRotateStopped: (() => void) | null = null
  private onTerrainChange: (() => void) | null = null
  private rotationRate = 1.0 // 1.0 = default (30° per 10s)
  private earthLayer: EarthTileLayerControl | null = null
  /** The volume on this globe and how it is drawn, kept here as well as
   *  in the layer so one set before the style loads is applied once the
   *  layer exists. */
  private volume: { spec: VolumeSpec; view: VolumeView } | null = null
  private pendingVolumeFrame: VolumeFrameSource | null = null
  /** Told of every change of `volumeState` for the volume set now. */
  private volumeStateListener: ((state: VolumeState) => void) | null = null
  /** The state last told, so a repeat is not. */
  private volumeStateTold: VolumeState = 'none'
  /** A readout that threw is logged once, not on every pointer move. */
  private volumePickFailed = false
  /** Whether the Earth's own effects are showing (no surface dataset,
   *  and not the ground under a published volume, `showVolumeGround`):
   *  MapLibre's atmosphere glow follows them, and a volume. */
  private earthEffectsShown = true
  private pendingTexture: HTMLCanvasElement | HTMLImageElement | null = null
  private pendingVideo: HTMLVideoElement | null = null
  /** Phase 3e: dataset overlay options buffered alongside the pending
   * texture/video so the eventual setDatasetTexture / setDatasetVideo
   * call gets the same per-dataset hints (bbox / lonOrigin /
   * isFlippedInY / celestialBody) the caller passed at request time. */
  private pendingDatasetOptions: DatasetOverlayOptions | null = null
  /** 0-based slot index for this renderer within its ViewportManager.
   * Reported on `camera_settled` / `map_click` so downstream queries
   * can separate primary vs secondary-panel activity. Defaults to 0
   * for single-viewport flows. */
  private slotIndex: number = 0
  /** Telemetry-only — returns the dataset id currently loaded in
   * this renderer's slot. Forwarded into `camera_settled` so
   * dashboards can split spatial-attention heatmaps by dataset
   * without a session-scoped join. Null when no dataset is loaded
   * (panel shows the default Earth). Caller-provided so MapRenderer
   * doesn't need to know about main.ts's panel-state model. */
  private getLayerId: (() => string | null) | null = null

  /**
   * Initialize the MapLibre map inside the given container element.
   * The container element is used directly as MapLibre's parent — the
   * caller is responsible for sizing and placing it in the DOM tree.
   *
   * In single-viewport mode (`main.ts`) the container is typically a
   * dedicated `<div class="map-viewport">` inside `#map-grid`. In
   * multi-viewport mode ViewportManager creates one such div per
   * panel. MapRenderer no longer creates its own wrapper.
   *
   * @param options.canvasId ID to set on the WebGL canvas element.
   * Defaults to `'globe-canvas'` for single-viewport backward compat;
   * ViewportManager passes unique IDs per panel to avoid DOM collisions.
   */
  init(
    container: HTMLElement,
    options?: {
      canvasId?: string
      slotIndex?: number
      getLayerId?: () => string | null
      /**
       * Fired when this panel's WebGL context is lost. **Once, and
       * never un-fired.**
       *
       * A lost context invalidates every GPU resource behind this
       * globe. MapLibre rebuilds its own on restore — which is why the
       * basemap tiles come back — but `earthTileLayer` is a custom
       * layer holding its textures and programs in closures, and
       * nothing rebuilds those. The panel therefore comes back with
       * tiles and no data, permanently.
       *
       * That is why there is no restore counterpart. An earlier draft
       * reported both edges as `onContextChange(lost: boolean)`, and
       * the panel notice cleared on the restore — withdrawing the only
       * user-visible diagnosis at the exact moment the globe was still
       * broken, and, where a stream had also failed, replacing it with
       * a notice pointing at the wrong subsystem. The notice itself
       * says *"reload to restore"*: clearing it without a reload
       * contradicts its own instruction. Raised in review.
       *
       * So the signal is one-way by construction, and the clear
       * belongs to whoever writes the repair half — rebuilding the
       * custom layer's programs and textures and re-uploading the
       * dataset — because that is the only event that makes it true.
       * A restore still logs, because "lost and came back" and "lost
       * and stayed lost" are different diagnoses.
       *
       * MapLibre's own docs say custom layers "should appropriately
       * handle `MapContextEvent` with `webglcontextlost` and
       * `webglcontextrestored`" — this is the detection half of doing
       * that.
       */
      onContextLost?: () => void
      /** Called when a person's move stops auto-rotate, so a control
       *  showing it on can say it is off: the Tools menu's button stayed
       *  pressed, and its next press turned rotation back on. */
      onAutoRotateStopped?: () => void
      /** Called when this globe's 3D terrain turns on or off, so a
       *  volume's chip, which gives the terrain's factor, is redrawn. */
      onTerrainChange?: () => void
      /** MapLibre projection. Defaults to `'globe'` for the main
       *  3D globe; the §6.9 catalog Map view passes `'mercator'`
       *  for a flat world map. */
      projection?: MapRendererProjection
    },
  ): void {
    this.container = container
    this.canvasId = options?.canvasId ?? 'globe-canvas'
    this.slotIndex = options?.slotIndex ?? 0
    this.getLayerId = options?.getLayerId ?? null
    this.onAutoRotateStopped = options?.onAutoRotateStopped ?? null
    this.onTerrainChange = options?.onTerrainChange ?? null
    this.projection = options?.projection ?? 'globe'

    // Inject dark popup styles (idempotent — skips if already present)
    if (!document.getElementById('sos-popup-style')) {
      const style = document.createElement('style')
      style.id = 'sos-popup-style'
      style.textContent = `
        .sos-popup .maplibregl-popup-content {
          background: rgba(13,13,18,0.92);
          backdrop-filter: blur(12px);
          padding: 0;
          border-radius: 6px;
          box-shadow: 0 2px 12px rgba(0,0,0,0.5);
        }
        .sos-popup .maplibregl-popup-tip {
          border-top-color: rgba(13,13,18,0.92);
        }
        .sos-popup .maplibregl-popup-close-button {
          color: #aaa;
          font-size: 16px;
          padding: 2px 6px;
        }
      `
      document.head.appendChild(style)
    }

    this.map = new maplibregl.Map({
      container,
      style: createGlobeStyle(this.projection),
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
      minZoom: MIN_ZOOM,
      maxZoom: MAX_ZOOM,
      // Stock attribution control disabled — Tools → Credits is
      // now the canonical surface for both basemap and dataset
      // attributions, sourced from `map.getStyle().sources[…].attribution`.
      // See src/ui/creditsPanel.ts for the design.
      attributionControl: false,
      // `preserveDrawingBuffer` lives under `canvasContextAttributes`, not at
      // the top level. MapLibre moved it there in 5.0 and it was left behind,
      // so for two majors the map has been running with the WebGL default of
      // `false` — `getContextAttributes()` on the live canvas confirms it. The
      // buffer is cleared after compositing, so `toDataURL` reads black, which
      // is what `captureScreenshot` and `screenshotService` hand to Orbit's
      // vision flow and the feedback form. It survived only on the timing of
      // reading inside the `map.once('render')` callback; the 1 s fallback
      // path captures nothing. Found in review of the MapLibre 6 migration.
      canvasContextAttributes: { preserveDrawingBuffer: true },
      maxPitch: 85,
      maxTileCacheSize: isMobile() ? 750 : 2000,
      // MapLibre's own words for what it labels itself, in the page's
      // language. A locale change reloads the page, so once is enough.
      locale: {
        'Marker.Title': t('viewport.marker.label'),
        'Popup.Close': t('viewport.popup.close'),
      },
    })

    // The catalog's flat coverage map has no use for turning or
    // tilting, and a region drawn on a turned or tilted map is not the
    // rectangle the user saw. Off, its key hint is the whole story.
    if (this.projection === 'mercator') {
      this.map.dragRotate.disable()
      this.map.keyboard.disableRotation()
      this.map.touchZoomRotate.disableRotation()
      this.map.touchPitch.disable()
    }

    // Double-click/double-tap resets to default view instead of zoom in
    this.map.doubleClickZoom.disable()
    const resetView = () => {
      this.map?.flyTo({
        center: DEFAULT_CENTER,
        zoom: DEFAULT_ZOOM,
        bearing: 0,
        pitch: 0,
        duration: 2000,
      })
    }
    // Loud on purpose, and at a level production does not filter: a
    // lost context is invisible from inside the app otherwise, and the
    // symptom a viewer reports — "the globe went black" — names no
    // cause. There is no console on the device this was found on.
    this.map.on('webglcontextlost', () => {
      this.markGraphicsLost()
      logger.error(`[Map] WebGL context lost on panel ${this.slotIndex} — every GPU resource for this globe is now invalid`)
      options?.onContextLost?.()
      // A volume's atlas went with the context, and nothing rebuilds it.
      this.tellVolumeState()
    })
    this.map.on('webglcontextrestored', () => {
      // A warning rather than info, and deliberately **not** a signal
      // that anything recovered: the context is back, the custom
      // layer's textures and programs are not, and this panel is still
      // broken. The notice stays up for that reason — see
      // `onContextLost`.
      logger.warn(`[Map] WebGL context restored on panel ${this.slotIndex} — MapLibre resources only; the dataset layer is not rebuilt, so the panel notice stands`)
    })

    this.map.on('dblclick', resetView)

    // Emit `camera_settled` after every user-driven move ends.
    // MapLibre fires `moveend` on every drag release, wheel stop,
    // and `flyTo` completion — good enough for "user parked the
    // camera here". The shared throttle in analytics/camera.ts
    // caps the emit rate to ≤ 30/min per session across 2D + VR.
    this.map.on('moveend', this.onMoveEnd)
    // `movestart` as well as `move`: an ease's first `move` waits a frame,
    // and its `movestart` already carries its mark.
    this.map.on('movestart', this.noteMove)
    this.map.on('move', this.noteMove)
    // The camera it opens at is a rest, so a first move that changes
    // nothing (+ at a zoom already at the limit) is not reported.
    this.lastRest = this.cameraKey()

    // Emit `map_click` on every single-click (not double-click,
    // which resets the view). Classification for now is simply
    // "surface" — marker / region hit-tests land in later commits
    // once dataset overlays expose layer ids.
    this.map.on('click', (e) => {
      // Query rendered features at the click point. The global
      // `click` event doesn't attach a features array — pull it
      // via queryRenderedFeatures. MapLibre returns layer-ordered
      // hits; the top-most is the visible one.
      const features = this.map?.queryRenderedFeatures(e.point) ?? []
      const top = features[0]
      const hitKind: 'surface' | 'marker' | 'feature' | 'region' = top ? 'feature' : 'surface'
      emit({
        event_type: 'map_click',
        slot_index: String(this.slotIndex),
        hit_kind: hitKind,
        hit_id: top?.id != null ? String(top.id) : '',
        lat: Math.round(e.lngLat.lat * 1000) / 1000,
        lon: Math.round(e.lngLat.lng * 1000) / 1000,
        zoom: Math.round(this.map!.getZoom() * 100) / 100,
      })
    })

    // Double-tap detection for touch (dblclick doesn't fire on touch devices)
    let lastTap = 0
    this.map.on('touchend', (e) => {
      // Only single-finger taps count as double-tap
      if (e.originalEvent.touches.length > 0) return
      const now = Date.now()
      if (now - lastTap < 350) {
        e.preventDefault()
        resetView()
        lastTap = 0
      } else {
        lastTap = now
      }
    })

    this.describeCanvas(container)

    // Add earth tile layer (2d — renders below labels), then skybox layer
    // (3d — renders after everything, uses depth test for stars behind globe).
    // Move label layers above the earth tile layer so they aren't darkened.
    //
    // `load` is the right signal and stays the primary one, but it is
    // not a *guaranteed* one: see `buildGlobeLayers` for why there is a
    // deadline behind it.
    this.map.on('load', () => this.buildGlobeLayers(container, 'load'))
    this.styleDeadline = setTimeout(
      () => this.buildGlobeLayers(container, 'deadline'),
      MapRenderer.STYLE_READY_DEADLINE_MS,
    )
  }

  /**
   * Longest we wait for MapLibre's `load` before building the globe's
   * own layers anyway.
   *
   * Generous, because the happy path must never take this branch on a
   * merely-slow connection — `load` firing at eight seconds is fine and
   * common, and building early would only add a redundant code path to
   * every session.
   */
  private static readonly STYLE_READY_DEADLINE_MS = 8_000

  private globeLayersBuilt = false
  private styleDeadline: ReturnType<typeof setTimeout> | null = null

  /**
   * Build the earth tile layer, the capture layer and the skybox, and
   * flush any dataset texture buffered before they existed.
   *
   * **Why this is not simply the `load` handler.** MapLibre fires `load`
   * only once *every source in the style* reports loaded, and the style
   * declares `openmaptiles` by TileJSON `url` — a network fetch to
   * OpenFreeMap that must resolve before the map is considered loaded.
   * That source exists for the labels and boundaries overlays, which are
   * **off by default** and live behind a Tools toggle. So a slow or
   * unreachable third-party basemap host could hold the globe's own
   * layers hostage indefinitely: no earth layer, so a dataset already
   * fetched and decoded sat in `pendingTexture` forever, and the globe
   * showed bare raster tiles with no day/night, no atmosphere, and — for
   * a data-encoded row — no probe source and therefore no value readout
   * and no Analyze panel. An optional decoration must not be able to
   * cost the visitor the thing they actually asked for.
   *
   * Observed in the visual-report harness, where OpenFreeMap is
   * unreachable: `load` never fired, and a data-encoded scene reported
   * "no dataset carrying values" against a globe that had one.
   *
   * The deadline path is safe because `addLayer` needs only the style
   * *parsed*, not every source *loaded*. This renderer hands MapLibre a
   * style **object** in the `Map` constructor (`style:
   * createGlobeStyle(...)`), so there is no style-document fetch to wait
   * on — construction applies it and MapLibre's internal loaded flag,
   * the one `addLayer` checks, is set from there. `Map#loaded()` is the
   * separate question of whether every *source* has finished, and that
   * is exactly the wait being bypassed.
   *
   * Runs once; whichever trigger arrives first wins.
   */
  private buildGlobeLayers(container: HTMLElement, trigger: 'load' | 'deadline'): void {
    if (this.globeLayersBuilt || !this.map) return
    this.globeLayersBuilt = true
    if (this.styleDeadline) {
      clearTimeout(this.styleDeadline)
      this.styleDeadline = null
    }
    if (trigger === 'deadline') {
      logger.warn(
        '[MapRenderer] Map `load` did not fire within ' +
          `${MapRenderer.STYLE_READY_DEADLINE_MS}ms — a style source is still ` +
          'pending. Building the globe layers anyway so the dataset is not ' +
          'held up by the basemap.',
      )
    }
    logger.info(`[MapRenderer] Map loaded with ${this.projection} projection`)

    // Collapse the compact attribution control so it doesn't cover the auto-rotate button
    const attrib = container.querySelector('.maplibregl-ctrl-attrib.maplibregl-compact')
    attrib?.classList.remove('maplibregl-compact-show')

    // The earth tile layer (day/night sphere shader, atmospheric
    // glow) and the skybox are 3D effects designed for globe
    // projection — they paint a textured Earth sphere + a
    // starfield over the basemap. In mercator they'd draw the
    // sphere on top of the flat raster tiles and obliterate the
    // basemap; the §6.9 catalog Map view explicitly wants the
    // raw flat GIBS composite as its basemap. Skipping the
    // custom layers entirely in mercator keeps the surface a
    // clean Blue/Black Marble raster — which is what the Map
    // view's bbox overlays need to read against.
    if (this.projection === 'mercator') {
      // Preload still runs so the GIBS HTTP cache warms for the
      // main globe even when the Map view mounts first.
      if (isMobile()) {
        this.map!.once('idle', () => preloadLowZoomTiles())
      } else {
        preloadLowZoomTiles()
      }
      return
    }

    this.earthLayer = createEarthTileLayer()
    this.earthLayer.onVolumeState(() => this.tellVolumeState())
    this.earthLayer.onVolumeReadsLanded(() => this.latLngVolumeReadsLanded?.())
    // Terrain turned on before this layer existed (the style parses a
    // frame after construction, the layer waits for `load` or its
    // deadline), so its effects sphere and a volume's floor are lifted
    // to the mesh MapLibre is drawing.
    if (this.isTerrainEnabled()) this.earthLayer.setTerrainExaggeration(TERRAIN_EXAGGERATION)

    // Layer order: black-marble → [capture] → blue-marble → [earth-tile] → labels → [skybox] → [volume]
    // Insert capture layer between Black Marble and Blue Marble
    this.map!.addLayer(
      this.earthLayer.captureLayer as unknown as maplibregl.LayerSpecification,
      'blue-marble-layer',
    )
    // Insert main earth effects layer after Blue Marble (at end of 2d layers)
    this.map!.addLayer(this.earthLayer.layer as unknown as maplibregl.LayerSpecification)

    // Move label/boundary layers above the earth tile layer
    for (const id of this.allOverlayLayerIds) {
      try { this.map!.moveLayer(id) } catch { /* layer may not exist */ }
    }

    // Add skybox as a separate 3d layer (renders after all 2d layers)
    this.map!.addLayer(this.earthLayer.skyboxLayer as unknown as maplibregl.LayerSpecification)
    // The volume after the stars, which would otherwise paint over any of
    // it that rises past the limb, and after the labels, since whatever on
    // the ground a column covers on screen lies behind it.
    this.map!.addLayer(this.earthLayer.volumeLayer as unknown as maplibregl.LayerSpecification)

    // A volume set before the layer existed, unless the context is gone.
    if (this.volume && !this.graphicsLost) {
      this.earthLayer.setVolumeView(this.volume.view)
      this.earthLayer.setVolume(this.volume.spec)
      if (this.pendingVolumeFrame) this.earthLayer.addVolumeFrame(this.pendingVolumeFrame)
      this.pendingVolumeFrame = null
    }
    // Unconditionally: a volume, or a dataset that hid the Earth's
    // effects, set before the style parsed had its `setSky` swallowed.
    this.applySkyGlow()

    // Re-apply the viewing transform before the buffered dataset, so
    // the LUT is already correct on the layer's first build rather
    // than being rebuilt a frame later — otherwise a globe restored
    // with a non-default palette flashes the publisher's ramp first.
    this.earthLayer.setColorScaleDisplay(this.colorScaleDisplay)

    // Apply any dataset texture/video that was buffered before the
    // layer was ready.
    //
    // The probe source is assigned here as well as on the direct
    // path. It used to be set only on the direct path, so a dataset
    // that finished loading *before* the layers were built — a fast
    // local asset, a warm cache, a fixtured scene — reached the globe
    // with no probe source at all. The value readout then reported
    // nothing for that dataset and looked exactly like a dataset with
    // nothing to report, for the rest of its life on screen.
    if (this.pendingTexture) {
      const opts = this.pendingDatasetOptions ?? undefined
      this.earthLayer.setDatasetTexture(this.pendingTexture, opts)
      this.probeSource = this.pendingTexture
      this.probeOptions = opts ?? null
      this.pendingTexture = null
      this.pendingDatasetOptions = null
      this.applyBaseLayerVisibility(opts)
    } else if (this.pendingVideo) {
      const opts = this.pendingDatasetOptions ?? undefined
      this.earthLayer.setDatasetVideo(this.pendingVideo, opts)
      this.probeSource = this.pendingVideo
      this.probeOptions = opts ?? null
      this.pendingVideo = null
      this.pendingDatasetOptions = null
      this.applyBaseLayerVisibility(opts)
    }

    logger.info('[MapRenderer] Earth tile + capture + skybox layers added, labels moved above')

    // Preload low-zoom tiles into browser/SW cache.
    // Mobile: wait for 'idle' (initial viewport tiles rendered) to avoid bandwidth contention.
    // Desktop: start immediately after layer setup.
    if (isMobile()) {
      this.map!.once('idle', () => preloadLowZoomTiles())
    } else {
      preloadLowZoomTiles()
    }
  }

  /** Return the underlying MapLibre map instance. */
  getMap(): MaplibreMap | null {
    return this.map
  }

  /** Return the projection this renderer was initialised with.
   *  Internal callers (the `moveend` → `emitCameraSettled` path
   *  on this class) read it to stamp the projection on telemetry;
   *  debug surfaces can also use it to distinguish the main globe
   *  from the §6.9 catalog Map view's mercator instance when both
   *  are mounted in the same session. The Map view's antimeridian
   *  polygon construction reads `MapBboxOverlay.crossesAntimeridian`
   *  on each bbox instead — the renderer-wide projection isn't
   *  the right signal there. */
  getProjection(): MapRendererProjection {
    return this.projection
  }

  /**
   * Register or clear the dataset-credits phantom source on this
   * panel's map. Pass a Dataset to set the credit; pass null to
   * clear it (after unload). The phantom source carries no
   * features and no layers reference it — it exists only to feed
   * its `attribution` string into MapLibre's source-attribution
   * pipeline so the Tools → Credits panel can read it back.
   *
   * See src/ui/creditsPanel.ts for the full design + composition
   * rules. Idempotent — calling with the same dataset twice is a
   * no-op beyond the redundant remove/add.
   */
  setDatasetCredits(dataset: Dataset | null): void {
    setDatasetCreditsSource(this.map, dataset)
  }

  /** Return the map canvas element for screenshot capture. */
  getCanvas(): HTMLCanvasElement | null {
    return this.map?.getCanvas() ?? null
  }

  /**
   * Force MapLibre to render a fresh frame and resolve once the render
   * event fires. Used as a prelude to screenshot capture so the WebGL
   * drawing buffer is guaranteed to be populated when we read pixels.
   *
   * Falls back to a short timeout if the render event never fires
   * (map hidden, disposed, or otherwise quiescent) so screenshot
   * callers don't hang forever.
   */
  async triggerFreshRender(): Promise<void> {
    const map = this.map
    if (!map) return
    const RENDER_WAIT_TIMEOUT_MS = 1000
    await new Promise<void>((resolve) => {
      let settled = false
      const timeoutId = window.setTimeout(() => {
        if (settled) return
        settled = true
        resolve()
      }, RENDER_WAIT_TIMEOUT_MS)
      map.once('render', () => {
        if (settled) return
        settled = true
        window.clearTimeout(timeoutId)
        resolve()
      })
      map.triggerRepaint()
    })
  }

  /**
   * Capture the current globe view as a JPEG data URL.
   *
   * A naive `canvas.toDataURL()` is unreliable on MapLibre — even with
   * `preserveDrawingBuffer: true`, the WebGL drawing buffer can be
   * cleared between frames when the map is idle, producing a black
   * image. We force a fresh repaint and wait for MapLibre to finish
   * rendering before reading pixels.
   *
   * @param options.maxSize Max dimension (px) on the longer edge of the
   * output image. Defaults to SCREENSHOT_MAX_SIZE (512) for the vision
   * flow. Pass `Infinity` (or a very large number) to skip the
   * downsample step — useful when compositing into a larger capture.
   *
   * Returns null if the map isn't initialized or the capture fails.
   */
  async captureScreenshot(options?: { maxSize?: number }): Promise<string | null> {
    const map = this.map
    if (!map) return null
    const maxSize = options?.maxSize ?? SCREENSHOT_MAX_SIZE
    try {
      await this.triggerFreshRender()
      const canvas = map.getCanvas()
      const { width, height } = canvas
      const scale = Math.min(1, maxSize / Math.max(width, height))
      if (scale < 1) {
        const offscreen = document.createElement('canvas')
        offscreen.width = Math.round(width * scale)
        offscreen.height = Math.round(height * scale)
        const ctx = offscreen.getContext('2d')
        if (!ctx) return canvas.toDataURL('image/jpeg', 0.6)
        ctx.drawImage(canvas, 0, 0, offscreen.width, offscreen.height)
        return offscreen.toDataURL('image/jpeg', 0.6)
      }
      return canvas.toDataURL('image/jpeg', 0.6)
    } catch (err) {
      logger.warn('[MapRenderer] captureScreenshot failed:', err)
      return null
    }
  }

  // --- Navigation ---

  /**
   * Fly the camera to a geographic location.
   * The third parameter is altitude in km (matching Three.js convention).
   * It's converted to a MapLibre zoom level.
   */
  flyTo(lat: number, lon: number, altitude?: number): Promise<void> {
    if (!this.map) return Promise.resolve()

    let zoom = this.map.getZoom()
    if (altitude !== undefined) {
      // Convert altitude (km) to MapLibre zoom level
      // At zoom 0, the view covers ~40,000 km. Each zoom level halves the view.
      // altitude ≈ EARTH_RADIUS_KM * 2 / 2^zoom → zoom ≈ log2(EARTH_RADIUS_KM * 2 / altitude)
      zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM,
        Math.log2(EARTH_RADIUS_KM * 2 / Math.max(altitude, 1))))
    }

    return new Promise<void>(resolve => {
      this.map!.once('moveend', () => resolve())
      this.map!.flyTo({
        center: [lon, lat],
        zoom,
        duration: 2500,
      })
    })
  }

  /**
   * Fly the camera to fit a bounding box.
   * bounds: [west, south, east, north] in degrees.
   */
  fitBounds(bounds: [number, number, number, number], options?: { padding?: number; duration?: number }): void {
    let [west, south, east, north] = bounds
    // Normalize antimeridian-crossing bounds (west > east) by wrapping east
    if (west > east) east += 360
    this.map?.fitBounds(
      [[west, south], [east, north]],
      {
        padding: options?.padding ?? 50,
        duration: options?.duration ?? 2500,
      },
    )
  }

  // --- Label & boundary layer toggles ---

  private readonly allOverlayLayerIds = ['coastline-halo', 'coastline', 'boundaries-halo', 'boundaries', 'country-labels', 'city-labels', 'ocean-labels']
  private readonly labelOnlyIds = ['country-labels', 'city-labels', 'ocean-labels']
  private readonly boundaryOnlyIds = ['coastline-halo', 'coastline', 'boundaries-halo', 'boundaries']

  /** Show or hide label layers only (country, city, ocean names). */
  toggleLabels(visible?: boolean): boolean {
    if (!this.map || !this.map.isStyleLoaded()) return false
    // Not `string`: MapLibre 6 types `getLayoutProperty` as the property's
    // real type, and `visibility` can be an expression as well as
    // 'visible' / 'none'. The comparison below is unchanged — an
    // expression is simply not 'none', which is the existing behaviour.
    let firstLayer: VisibilitySpecification | undefined
    try { firstLayer = this.map.getLayoutProperty('country-labels', 'visibility') } catch { /* style not ready */ }
    const show = visible ?? (firstLayer === 'none' || firstLayer === undefined)
    const vis = show ? 'visible' : 'none'
    for (const id of this.labelOnlyIds) {
      try { this.map.setLayoutProperty(id, 'visibility', vis) } catch { /* noop */ }
    }
    return show
  }

  /** Show or hide boundary + coastline lines. */
  toggleBoundaries(visible?: boolean): boolean {
    if (!this.map || !this.map.isStyleLoaded()) return false
    let current: VisibilitySpecification | undefined
    try { current = this.map.getLayoutProperty('boundaries', 'visibility') } catch { /* style not ready */ }
    const show = visible ?? (current === 'none' || current === undefined)
    const vis = show ? 'visible' : 'none'
    for (const id of this.boundaryOnlyIds) {
      try { this.map.setLayoutProperty(id, 'visibility', vis) } catch { /* noop */ }
    }
    return show
  }

  // --- Markers & popups ---

  private markers: maplibregl.Marker[] = []

  /** Add a marker at the given coordinates with an optional popup label.
   *  The popup opens automatically so the label is immediately visible. */
  addMarker(lat: number, lng: number, label?: string): maplibregl.Marker | null {
    if (!this.map) return null
    const marker = new maplibregl.Marker({ color: '#4da6ff' })
      .setLngLat([lng, lat])
    // Named by its label. An unlabelled marker gets the same word
    // MapLibre would give it through the map's `locale`, set here so
    // the name does not depend on that option reaching this map.
    marker.getElement().setAttribute('aria-label', label || t('viewport.marker.label'))
    if (label) {
      const popupContent = document.createElement('div')
      popupContent.style.cssText = 'color:#fff;background:rgba(13,13,18,0.92);padding:6px 10px;border-radius:6px;font:13px/1.4 system-ui,sans-serif;white-space:nowrap;'
      popupContent.textContent = label
      // Opened by itself below, so it must not take focus: Orbit and
      // tours place these while someone may be typing in the chat.
      marker.setPopup(new maplibregl.Popup({ offset: 25, className: 'sos-popup', focusAfterOpen: false }).setDOMContent(popupContent))
    }
    marker.addTo(this.map)
    // Auto-open popup so label is immediately visible
    if (label) marker.togglePopup()
    this.markers.push(marker)
    return marker
  }

  /** Remove all markers from the map. */
  clearMarkers(): void {
    for (const m of this.markers) m.remove()
    this.markers = []
  }

  // --- 3D Terrain ---

  /** Set when this globe's WebGL context is lost, and never cleared. */
  private graphicsLost = false

  /**
   * Whether this globe has lost its WebGL context since it was made.
   * Sticky, as the panel's "reload to restore" notice is: a restored
   * context brings back MapLibre's resources but not this renderer's
   * layers. Lets a control that this globe refuses say why, rather than
   * telling someone to try again on a panel that needs a reload.
   */
  hasLostGraphics(): boolean {
    return this.graphicsLost
  }

  /**
   * Record a lost WebGL context. Terrain stops being drawn then, though
   * MapLibre still holds its terrain options, so the panel's listener
   * hears of it as of any other change in what is drawn: the Tools
   * menu's button and a volume's chip follow the globe. MapLibre's
   * options are left as they are, and so is the visitor's choice. The
   * earth layer keeps its factor too: nothing draws on a lost context,
   * and the flag is sticky (a restored context rebuilds none of this
   * renderer's layers), so the two never meet on screen.
   */
  private markGraphicsLost(): void {
    const wasDrawn = this.isTerrainEnabled()
    this.graphicsLost = true
    if (!wasDrawn) return
    try {
      this.onTerrainChange?.()
    } catch (err) {
      logger.warn('[MapRenderer] terrain change listener failed:', err)
    }
  }

  /** Whether 3D terrain is drawn, as MapLibre has it rather than as it
   *  was last asked for: a `setTerrain` that does not apply need not
   *  throw (a spec that fails validation is reported as an event).
   *  Never on a globe that has lost its WebGL context: MapLibre's
   *  `getTerrain()` returns the options it was given, not whether it can
   *  draw them, and a lost globe draws nothing until a reload. */
  isTerrainEnabled(): boolean {
    return !this.graphicsLost && this.map?.getTerrain() != null
  }

  /**
   * Turn 3D terrain elevation on or off (flip it with no argument), and
   * return whether terrain is drawn afterwards. That is the requested
   * state when the change was applied, and the unchanged state when it
   * was refused, so a caller can compare the two to tell. Asking for
   * the state already drawn does nothing, so MapLibre does not rebuild
   * its terrain mesh.
   *
   * The precondition is MapLibre's own: `setTerrain` needs the style
   * *parsed*, and throws until it is. It does not need every source
   * *loaded*, which is what `isStyleLoaded()` asks and what this once
   * checked: that is false whenever any tile is still arriving, which
   * while the globe auto-rotates is most of the time, so a click often
   * did nothing. MapLibre parses the style object this renderer hands it
   * on the first animation frame after construction (`style.load`
   * fires then), so on a visible page a refusal is limited to that
   * frame. A page in a background tab runs no animation frames and
   * refuses until it is shown. A globe whose WebGL context is lost
   * refuses every change, and leaves MapLibre's options alone.
   *
   * MapLibre's terrain mesh and the earth layer's effects sphere change
   * together, here and nowhere else; `buildGlobeLayers` seeds a layer
   * built after terrain was turned on. `onTerrainChange` hears of a
   * change only when what is drawn changed, so a refused request does
   * not redraw a volume's chip for a factor that did not move.
   */
  toggleTerrain(enabled?: boolean): boolean {
    if (!this.map || this.graphicsLost) return false
    const drawn = this.isTerrainEnabled()
    const target = enabled ?? !drawn
    if (target === drawn) return drawn
    try {
      this.map.setTerrain(target ? { source: 'terrain-dem', exaggeration: TERRAIN_EXAGGERATION } : null)
    } catch (err) {
      logger.warn('[MapRenderer] 3D terrain not changed:', err)
    }
    const now = this.isTerrainEnabled()
    // A refused change leaves the earth layer as it is: it already holds
    // the drawn factor, and handing it again costs a repaint.
    if (now === drawn) return now
    this.earthLayer?.setTerrainExaggeration(now ? TERRAIN_EXAGGERATION : 0)
    // The volume's floor moved: a reading at the center is read again.
    this.latLngVolumeRedrawn?.()
    // Isolated, so a listener that throws cannot stop the caller's loop
    // over panels partway, leaving the rest untoggled.
    try {
      this.onTerrainChange?.()
    } catch (err) {
      logger.warn('[MapRenderer] terrain change listener failed:', err)
    }
    return now
  }

  /** The factor this globe draws its 3D terrain at, 0 with terrain off:
   *  the number the volume's floor is lifted by, and the chip gives. */
  terrainExaggeration(): number {
    return this.isTerrainEnabled() ? TERRAIN_EXAGGERATION : 0
  }

  /** Toggle auto-rotation and return the new state. */
  toggleAutoRotate(): boolean {
    this.autoRotating = !this.autoRotating
    if (this.autoRotating) {
      this.startAutoRotate()
    } else {
      this.stopAutoRotate()
    }
    return this.autoRotating
  }

  /**
   * Set the globe rotation rate. 0 = stop, 1.0 = default (30°/10s), 2.0 = double speed.
   * Starts rotation if rate > 0 and not already rotating; stops if rate is 0.
   */
  setRotationRate(rate: number): void {
    this.rotationRate = Math.max(0, Math.min(2, rate))
    if (this.rotationRate > 0) {
      if (!this.autoRotating) {
        this.autoRotating = true
        this.startAutoRotate()
      } else {
        // Restart with new rate
        this.startAutoRotate()
      }
    } else {
      this.autoRotating = false
      this.stopAutoRotate()
    }
  }

  /**
   * A settled camera, reported when a person moved it, or a tour or
   * Orbit did. Not reported: auto-rotate's motion, and any move that
   * settles while auto-rotation is still on (a tour's or Orbit's
   * included, since only a person's input stops it), a panel kept in
   * step with another (below), and a move that changed nothing. Counted
   * for `cameraSettles` by its own rule, below.
   */
  private onMoveEnd = (e?: object): void => {
    if (!this.map) return
    // A move that changed nothing: a key the camera is at the limit
    // of (+ at full zoom, Shift+arrows on the flat map, which cannot
    // turn), which MapLibre still runs as an ease and ends with a
    // `moveend`. Compared with the camera at the last `moveend` of any
    // kind, so one after a synced or rotated move is judged from where
    // the camera was, not from the last row sent.
    const rest = this.cameraKey()
    const unchanged = rest === this.lastRest
    this.lastRest = rest
    if (unchanged) return
    // Counted before the reporting filters, a panel kept in step
    // included: whoever moved it, the view is one someone chose. Not the
    // spin's, which its eases mark (on a panel in step too), wherever it
    // was stopped; but a tour's or Orbit's move while the globe spins
    // counts, which `autoRotating` alone would hide, and so does one a
    // press stopped, since the camera stays where the person stopped it.
    if (!isAutoRotateMove(e)) this.settles++
    // A panel kept in step with another moves by `jumpTo` on every
    // frame of the other's motion, and each `jumpTo` ends with a
    // `moveend`, so a drag on one of four globes sent three settles a
    // frame until the budget ran out, and the drag's own settle was
    // dropped. The panel that moved reports; its siblings do not.
    if (isCameraSync(e)) return
    if (this.cancellingRotation) return
    // Skip moves driven by auto-rotate: it sweeps the centre
    // longitude on a timer (`easeTo` every 10s), and each ease
    // completion is a `moveend`. Those are globe spin, not
    // attention — emitting them paints a spurious latitude-wide
    // band of bins across the spatial heatmap. User interaction
    // clears `autoRotating` (mousedown/touchstart, and a move that
    // carries its event: the keyboard, the wheel) before any real
    // move settles, so genuine settles still emit.
    if (this.autoRotating) return
    const center = this.map.getCenter()
    emitCameraSettled({
      slot_index: String(this.slotIndex),
      projection: this.projection,
      center_lat: center.lat,
      center_lon: center.lng,
      zoom: this.map.getZoom(),
      bearing: this.map.getBearing(),
      pitch: this.map.getPitch(),
      layer_id: this.getLayerId?.() ?? '',
    })
  }

  /** Camera moves that came to rest somewhere new, auto-rotation's
   *  aside (`onMoveEnd`). */
  private settles = 0
  /** Whether the camera's latest motion was auto-rotation's spin, read
   *  from each `move` event's mark (`isMovingByChoice`). */
  private moveSpun = false
  private noteMove = (e?: object): void => {
    this.moveSpun = isAutoRotateMove(e)
  }

  /**
   * How many times the camera has come to rest somewhere new by anyone's
   * choice: a person, a tour, Orbit, a panel it is kept in step with.
   * Auto-rotation's spin does not count. Compared across an await, it
   * tells whether someone chose a view meanwhile, which a volume framed
   * on arrival must not undo (`docs/VOLUMETRIC_PHASE4_PLAN.md` §4d).
   */
  cameraSettles(): number {
    return this.settles
  }

  /** The camera is moving, and not by auto-rotation's spin: a person, a
   *  tour or Orbit is choosing a view now, spinning globe or not. */
  isMovingByChoice(): boolean {
    return !!this.map?.isMoving() && !this.moveSpun
  }

  /** The camera as one string, to tell a move that changed nothing. */
  private cameraKey(): string | null {
    if (!this.map) return null
    const c = this.map.getCenter()
    return `${c.lng},${c.lat},${this.map.getZoom()},${this.map.getBearing()},${this.map.getPitch()}`
  }

  private stopOnInteraction = () => this.interruptAutoRotate()

  /**
   * Stop auto-rotate for a person's press on this globe, or for their
   * press, key or wheel on another panel kept in step with it
   * (`ViewportManager`), cancelling whatever ease this globe is in: the
   * rotation's, or one a tour or the volume's tilt started, as a press
   * on this globe always has. That ease's `moveend` is not reported:
   * it is where the spin happened to be, not where anyone looked.
   */
  interruptAutoRotate(): void {
    if (!this.autoRotating) return
    this.autoRotating = false
    this.cancellingRotation = true
    try {
      this.stopAutoRotate()
    } finally {
      this.cancellingRotation = false
    }
    this.onAutoRotateStopped?.()
  }

  /**
   * A move a person started: the keyboard and the wheel, which fire no
   * mousedown, carry the event that caused them. Auto-rotate's own
   * eases carry none. Without this an arrow key moved the globe and
   * the next tick spun it on, and the move was never reported.
   *
   * It leaves the ease alone. This runs inside MapLibre's own gesture,
   * which has already ended the rotation's ease by now, and `stop()`
   * from here cancels the gesture instead: measured on MapLibre 6.9.1,
   * a wheel notch zoomed a tenth of its step and its settle was
   * reported early and then again.
   */
  private stopOnUserMove = (e: { originalEvent?: unknown }) => {
    if (!e.originalEvent || !this.autoRotating) return
    this.autoRotating = false
    this.stopAutoRotate({ cancelEase: false })
    this.onAutoRotateStopped?.()
  }

  private startAutoRotate(): void {
    this.stopAutoRotate()
    // Shift the center longitude to rotate around the polar axis (west-to-east).
    // This avoids the wobble caused by bearing rotation on a tilted globe.
    const degreesPerCycle = 30 * this.rotationRate
    const rotate = () => {
      if (!this.map || !this.autoRotating) return
      const center = this.map.getCenter()
      this.map.easeTo({
        center: [center.lng - degreesPerCycle, center.lat],
        duration: 10000,
        easing: (t: number) => t, // linear
      }, AUTO_ROTATE_EVENT)
    }
    rotate()
    this.autoRotateInterval = window.setInterval(rotate, 10000)

    // Stop auto-rotate on user interaction
    this.map?.on('mousedown', this.stopOnInteraction)
    this.map?.on('touchstart', this.stopOnInteraction)
    this.map?.on('movestart', this.stopOnUserMove)
  }

  private stopAutoRotate(options: { cancelEase?: boolean } = {}): void {
    if (this.autoRotateInterval !== null) {
      clearInterval(this.autoRotateInterval)
      this.autoRotateInterval = null
    }
    this.map?.off('mousedown', this.stopOnInteraction)
    this.map?.off('touchstart', this.stopOnInteraction)
    this.map?.off('movestart', this.stopOnUserMove)
    if (options.cancelEase !== false) this.map?.stop() // cancel any in-flight easeTo
  }

  // --- Lat/lng tracking ---

  /**
   * Register callbacks for the cursor lat/lng display (and, for a
   * data-encoded dataset, the value readout that hangs off it).
   *
   * Three fixes over the original, all of which the data-encoded
   * readout made visible by giving the callback something more
   * consequential to say than a coordinate:
   *
   *   - Previous handlers are removed first. This used to stack a
   *     new pair on every call, so a second invocation drove the
   *     display twice per pointer event.
   *   - `touchmove` alongside `mousemove`, so a touch drag reports
   *     too. These are the events MapLibre actually fires; it has no
   *     `pointermove`/`pointerout`, and `Evented.on` accepts an
   *     unknown name without complaint, so registering those bound a
   *     handler that could never run. There is no touch equivalent of
   *     `mouseout` in play deliberately: a finger has no hover state,
   *     and clearing on lift would erase the reading at the moment it
   *     became readable.
   *   - Off-globe returns nothing, unless a volume shows there.
   *     MapLibre's `e.lngLat` unprojects even where the sphere isn't,
   *     so the corners of the viewport used to report a coordinate for
   *     empty space.
   *
   * Over a volume the third argument is the voxel the pointer is on,
   * and `lat` / `lng` are its centre; `'unread'` where a volume may
   * show but the readout cannot say what, with `lat` / `lng` `NaN`
   * (`VolumeReadout`); `null` for the surface, as before. A volume is
   * read again where the pointer rests once the camera stops, since the
   * picture moved under it, and not at all while a finger moves the
   * camera: each reading reads back from the GPU, and mid-gesture the
   * picture under the finger is changing anyway. Three details carry
   * that. The read waits for the frame painted after `moveend`, which
   * MapLibre fires before painting the camera's last frame, so it
   * marches what is on screen. A mouse's resting place is taken from the
   * button's release too, since MapLibre holds `mousemove` back during a
   * drag. And a finger's is read once and forgotten: it has no resting
   * place, and kept, every later move of this globe (a sibling panel's
   * lockstep, each frame) would read at a point nobody is touching.
   * That includes the mouse events a browser sends after a tap, which
   * count as the finger's: a browser repeats no pointer event for them,
   * so the last pointer event's `pointerType` says where they came from
   * (`firesTouchEvents` before any has been seen). Only a finger moving
   * the camera holds a read back; a tap during an ease reads at once.
   *
   * A volume's texels come back from the GPU without the read waiting
   * for them (Phase 4e-3, `probeVolumeAt`). Where they are not back yet
   * nothing is called and the strip keeps what it showed; the same point
   * is read again, by the frame drawn then, once they land a frame or
   * two later. A reading asked for since, a clear, a volume set or
   * dropped, any camera move, or the pointer leaving the canvas (for a
   * pointer's) drops the one waiting. A new timestep does not take the
   * place of a pointer's reading waiting over a center reading shown,
   * and a center reading to be said stays one to be said when a new
   * timestep reads the center again before it lands.
   *
   * **A keyboard reads the center of the view** (WCAG 2.1.1,
   * `docs/VOLUMETRIC_DATA_PLAN.md` Part 6). Over a volume that is drawn
   * (`volumeState` `ready`), once a move the arrow or zoom keys made
   * comes to rest, the center of the view is read and the fourth
   * argument is `'center'`, so the owner can say it once; Enter on the
   * canvas reads it again, where the camera rests (stopping
   * auto-rotation, which would never rest). Four details carry that:
   *
   *   - A move is the keyboard's when its `movestart` carries a
   *     `KeyboardEvent` (MapLibre's keyboard handler passes it). Every
   *     move takes the center elsewhere, so each puts a center reading
   *     away (`onClear`, the mark hidden) rather than leave a place the
   *     view has left; a keyboard move's own resting place is read
   *     once it stops, and other moves (a tour's flight, auto-rotation,
   *     Orbit framing the volume, a panel kept in step) read nothing.
   *   - Read on the frame painted after the last `moveend` with the
   *     camera still and no key held, never before it: the readout
   *     reads by the frame last drawn (`probeVolumeAt`), so a key let
   *     go, or Enter pressed, between `moveend` and that frame asks for
   *     a frame and reads by it. A held arrow key repeats, each repeat
   *     a move of its own; with reduced motion each lands at once.
   *     Either way it reads where it stops, once, on the key's
   *     release. Keys pressed with Ctrl, Alt or Cmd are not counted:
   *     MapLibre ignores them, and macOS sends no keyup for a key
   *     pressed with Cmd.
   *   - The center is `getCenter()`, which is always on the globe, its
   *     longitude folded into −180..180 (MapLibre's keeps counting).
   *   - A pointer that moves gets the readout back; one that did not
   *     move (a browser's `mousemove` under a resting pointer) does not
   *     take it from the keyboard.
   *
   * A mark shows where a center reading was taken, while it is the one
   * shown. A volume set or dropped puts away a reading of the last one
   * (`setVolume`). A new timestep, view of the volume or terrain can
   * change the cell read at the center with the camera still
   * (`addVolumeFrame`, `setVolumeView`, `toggleTerrain`), so a center
   * reading is taken again from the next frame, with a fifth argument
   * `true`: the owner shows it and says nothing new, since playing, a
   * timestep comes every third of a second. Only over a volume: a 2D dataset's values reach the
   * keyboard through Analyze and Orbit's tools, which read no volume.
   */
  setLatLngCallbacks(
    onUpdate: (lat: number, lng: number, volume?: VolumeReadout, at?: ReadoutPlace, again?: boolean) => void,
    onClear: () => void
  ): void {
    const map = this.map
    if (!map) return
    this.clearLatLngCallbacks()
    /** Where the pointer was last over the canvas, for reading again. */
    let rest: { x: number; y: number; touch: boolean } | null = null
    /** A camera move ended and its last frame is not painted yet. */
    let due = false
    /** The move under way, or the last one, was the keyboard's: read
     *  the center of the view once it rests. */
    let keyDue = false
    /** Enter asked for the center while the camera moved: read it once
     *  the camera rests, through any move but the pointer's. */
    let enterDue = false
    /** What the 3D layer draws changed (a new timestep, its view, the
     *  terrain) under a reading at the center: read it again from the
     *  next frame, which is the one `probeVolumeAt` reads by. */
    let redrawn = false
    /** Keys down on the canvas, modifiers aside, so a held key's
     *  repeats read once, where it stops. */
    const held = new Set<string>()
    /** A reading whose texels are on their way from the GPU: where, and
     *  how, to take it again once they land. */
    let waiting: { point: { x: number; y: number }; at: ReadoutPlace; again: boolean } | null = null
    /** What the strip shows: where it was read, and whether it says
     *  anything of the 3D layer (a voxel, `'unread'`, or nothing at the
     *  center). `null` while it says nothing. */
    let shown: { at: ReadoutPlace; ofVolume: boolean } | null = null
    /** The kind of pointer last pressed or moved over the canvas
     *  (`mouse`, `pen`, `touch`). Pointer events come before a touch's
     *  own and are not repeated for the mouse events after a tap. */
    let pointer: string | null = null
    const container = map.getCanvasContainer()
    const sawPointer = (e: PointerEvent) => {
      pointer = e.pointerType
    }

    /** Whether a pointer event came from a finger: a touch, or the
     *  mouse events a browser sends after a tap. */
    const byFinger = (e: maplibregl.MapMouseEvent | maplibregl.MapTouchEvent): boolean => {
      if (e.type === 'touchmove') return true
      if (pointer) return pointer === 'touch'
      const caps = (e.originalEvent as { sourceCapabilities?: { firesTouchEvents?: boolean } } | undefined)
        ?.sourceCapabilities
      return caps?.firesTouchEvents === true
    }

    const update = (lat: number, lng: number, volume: VolumeReadout, at: ReadoutPlace, again: boolean) => {
      shown = { at, ofVolume: volume !== null || at === 'center' }
      if (again) onUpdate(lat, lng, volume, at, true)
      else onUpdate(lat, lng, volume, at)
      // After the reading, so the mark never stands over one not taken.
      this.showCenterMark(at === 'center')
    }
    const clear = () => {
      shown = null
      waiting = null
      this.showCenterMark(false)
      onClear()
    }
    this.latLngVolumeChanged = () => {
      waiting = null
      if (shown?.ofVolume) clear()
    }
    this.latLngVolumeReadsLanded = () => {
      const again = waiting
      if (!again) return
      waiting = null
      if (again.at === 'center') {
        readCenter(again.again)
        return
      }
      read({ point: again.point, lngLat: map.unproject([again.point.x, again.point.y]) }, 'pointer', again.again)
    }
    this.latLngVolumeRedrawn = () => {
      // A pointer's reading on its way replaces the center's when it
      // lands; reading the center again would drop it.
      if (shown?.at !== 'center' || waiting?.at === 'pointer') return
      // Read again rather than cleared: playing at 3 timesteps a second,
      // a cleared reading would stand for a third of a second, and be
      // gone before it was said.
      redrawn = true
      map.triggerRepaint()
    }

    const read = (
      e: { point: { x: number; y: number }; lngLat: { lat: number; lng: number } },
      at: ReadoutPlace,
      again = false,
    ) => {
      // A center reading still to be said stays so when a new timestep
      // reads the center again before its texels land.
      if (at === 'center' && again && waiting?.at === 'center' && !waiting.again) again = false
      // A volume first, and off the globe too: a column can rise past the
      // limb, and over a volume the surface point under the pointer lies
      // behind what the pointer is on (`probeVolumeAt`).
      const volume = this.probeVolumeAt(e.point)
      // Not back from the GPU yet: the strip keeps what it shows, and
      // this point is read again once they land.
      waiting = volume === 'pending' ? { point: { x: e.point.x, y: e.point.y }, at, again } : null
      if (volume === 'pending') return
      if (volume === 'unread') {
        update(NaN, NaN, 'unread', at, again)
        return
      }
      if (volume) {
        update(volume.lat, volume.lon, volume, at, again)
        return
      }
      // The center of the view is always on the globe.
      if (at === 'pointer' && !this.isPointerOnGlobe(e)) {
        clear()
        return
      }
      update(e.lngLat.lat, wrapLongitude(e.lngLat.lng), null, at, again)
    }
    /** Read the center of the view: after a keyboard move or Enter, or
     *  `again` for a new picture of the same place, which says nothing
     *  new (`bindLatLngReadout`). */
    const readCenter = (again = false) => {
      if (!again) {
        due = false
        keyDue = false
        enterDue = false
      }
      if (!this.volume || this.volumeState() !== 'ready') {
        // A reading of a volume that no longer draws is not the center's.
        if (again) clear()
        return
      }
      const canvas = map.getCanvas()
      read({ point: { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 }, lngLat: map.getCenter() }, 'center', again)
    }
    const move = (e: maplibregl.MapMouseEvent | maplibregl.MapTouchEvent) => {
      const touch = byFinger(e)
      // A browser can send `mousemove` under a pointer that has not
      // moved (after a scroll, or what lies under it changing); that
      // takes nothing from the keyboard.
      if (!touch && (keyDue || shown?.at === 'center' || waiting?.at === 'center') && pointerStill(e, rest)) return
      rest = { x: e.point.x, y: e.point.y, touch }
      keyDue = false
      enterDue = false
      if (this.volume && e.type === 'touchmove' && map.isMoving()) return
      read(e, 'pointer')
    }
    const released = (e: maplibregl.MapMouseEvent) => {
      rest = { x: e.point.x, y: e.point.y, touch: byFinger(e) }
    }
    const started = (e?: { originalEvent?: unknown }) => {
      keyDue = isKeyboardMove(e)
      // What is waited on was read by a view that is going: a center no
      // longer the view's, or a point over another place. Where the move
      // rests is read anew (`painted`).
      waiting = null
      // The center has gone elsewhere, and a reading of where it was
      // would stand in the strip, and in Orbit's picture of the screen,
      // as the center's; and would be said while a key moves the view
      // on. Only where the keyboard's move rests is read and said.
      if (shown?.at === 'center') clear()
    }
    const settled = () => {
      // MapLibre asks for a frame on every `moveend` (its own listener,
      // registered first), `stop()`'s included.
      due = true
    }
    const painted = () => {
      if (redrawn) {
        redrawn = false
        // A move since would have cleared it, and reads the center anew.
        if (shown?.at === 'center' && waiting?.at !== 'pointer' && !due && !map.isMoving()) readCenter(true)
      }
      if (!due) return
      if (keyDue || enterDue) {
        // A held key starts the next ease before this frame, or (with
        // reduced motion) has already landed it: wait for the camera to
        // stop and the key to come up.
        if (map.isMoving() || held.size > 0) return
        readCenter()
        return
      }
      due = false
      const at = rest
      // Forgotten whether or not a volume shows now, or the next one
      // would be read once where a finger lifted before it appeared.
      if (at?.touch) rest = null
      if (!at || !this.volume) return
      read({ point: at, lngLat: map.unproject([at.x, at.y]) }, 'pointer')
    }
    const out = () => {
      rest = null
      // A pointer's reading on its way is of a place it has left.
      if (waiting?.at === 'pointer') waiting = null
      // The pointer leaving says nothing of the keyboard's reading, shown
      // or still on its way (Enter or a key move answered 'pending').
      if (shown?.at === 'center') return
      const center = waiting
      // A pointer's reading shown is of a place it has left; the center's
      // on its way still lands, and is still said (PR 610 review).
      clear()
      waiting = center
    }
    const keyDown = (e: KeyboardEvent) => {
      if (MODIFIER_KEYS.has(e.key)) return
      // Not with Ctrl, Alt or Cmd, which MapLibre's keys ignore: a key
      // pressed with Cmd sends no keyup on macOS (Cmd+= zooms the
      // page), and would hold every later reading back.
      if (e.altKey || e.ctrlKey || e.metaKey) return
      held.add(e.code || e.key)
      if (e.key !== 'Enter' || e.repeat || e.shiftKey) return
      if (e.target !== map.getCanvas()) return
      if (!this.volume || this.volumeState() !== 'ready') return
      // Read again where the camera rests: now, or once a move under
      // way stops. The spin would never stop by itself.
      this.interruptAutoRotate()
      // A move that has ended but whose last frame is not painted yet
      // (`due`) waits for that frame too: the readout reads by the
      // frame last drawn.
      if (map.isMoving() || due) {
        enterDue = true
        return
      }
      readCenter()
    }
    const keyUp = (e: KeyboardEvent) => {
      // Keys pressed with Cmd held send no keyup of their own.
      if (e.key === 'Meta') held.clear()
      held.delete(e.code || e.key)
      // The frame after the move may have been painted while the key
      // was down, and a still map paints no other: ask for one, and read
      // by it (`painted`), since the readout reads by the frame last
      // drawn, and a key let go before that frame would read the one
      // before the move ended.
      if (held.size === 0 && due && (keyDue || enterDue) && !map.isMoving()) map.triggerRepaint()
    }
    const letGo = () => {
      // Focus left the canvas, or the window lost it: the keys come up
      // elsewhere.
      held.clear()
    }
    map.on('mousemove', move)
    map.on('touchmove', move)
    container.addEventListener('pointerdown', sawPointer, { capture: true, passive: true })
    container.addEventListener('pointermove', sawPointer, { capture: true, passive: true })
    container.addEventListener('keydown', keyDown)
    container.addEventListener('keyup', keyUp)
    container.addEventListener('focusout', letGo)
    window.addEventListener('blur', letGo)
    map.on('mouseup', released)
    map.on('mouseout', out)
    map.on('movestart', started)
    map.on('moveend', settled)
    map.on('render', painted)
    this.latLngUnsubscribe = () => {
      this.showCenterMark(false)
      this.latLngVolumeChanged = null
      this.latLngVolumeRedrawn = null
      this.latLngVolumeReadsLanded = null
      map.off('mousemove', move)
      map.off('touchmove', move)
      container.removeEventListener('pointerdown', sawPointer, { capture: true })
      container.removeEventListener('pointermove', sawPointer, { capture: true })
      container.removeEventListener('keydown', keyDown)
      container.removeEventListener('keyup', keyUp)
      container.removeEventListener('focusout', letGo)
      window.removeEventListener('blur', letGo)
      map.off('mouseup', released)
      map.off('mouseout', out)
      map.off('movestart', started)
      map.off('moveend', settled)
      map.off('render', painted)
    }
    this.refreshVolumeKeys()
  }

  /**
   * Apply a palette / stretch / threshold transform to a data-encoded
   * dataset on this globe.
   *
   * A viewing decision, not a data one: the LUT the shader samples is
   * rebuilt and nothing else moves. `probeValueAt` keeps reporting the
   * same physical value under the same pixel, which is the invariant
   * `colorScaleDisplay` exists to protect — see its docstring.
   *
   * Buffered when the earth layer has not been created yet, the same
   * way `updateTexture` buffers, so a display chosen before the first
   * dataset finishes loading is not silently dropped.
   */
  setColorScaleDisplay(display: ColorScaleDisplay): void {
    this.colorScaleDisplay = display
    this.earthLayer?.setColorScaleDisplay(display)
  }

  /** The transform currently applied to this globe. */
  getColorScaleDisplay(): ColorScaleDisplay {
    return this.colorScaleDisplay
  }

  /**
   * Everything the statistics reducers need for the currently displayed
   * frame, or `null` when there is nothing to compute over.
   *
   * All-or-nothing on purpose: a snapshot without its scale is a grid of
   * meaningless bytes, and a scale without the bbox would put every
   * texel at the wrong latitude. Handing back one object means a caller
   * cannot pair a frame with the previous dataset's metadata.
   *
   * **Not for pointer handlers.** This reads the whole frame — see
   * `GlLumaSampler.snapshot`. Call it from an explicit user action.
   */
  analysisFrame(): {
    snapshot: LumaSnapshot
    scale: ColorScale
    options: DatasetOverlayOptions
  } | null {
    const options = this.probeOptions
    if (!this.probeSource || !options?.colorScale) return null
    const sampler = getSharedLumaSampler()
    if (!sampler) return null
    const snapshot = sampler.snapshot(this.probeSource)
    if (!snapshot) return null
    return { snapshot, scale: options.colorScale, options }
  }

  /**
   * Identity of the frame currently on the globe.
   *
   * The *same* expression `glLumaSampler` keys its snapshot cache on, so
   * "this string changed" and "the sampler would read a different frame"
   * are the same statement by construction rather than by coincidence.
   *
   * Deliberately not the `#time-label` text: that is snapped to the
   * dataset's display interval, so several video frames can share one
   * label, and it is hidden entirely for a dataset without start/end
   * times — a watch built on it goes silently inert exactly when it is
   * most needed. Costs a property read; no readback, no upload.
   */
  currentFrameId(): string | null {
    const source = this.probeSource
    if (!source) return null
    return source instanceof HTMLVideoElement ? `${source.currentTime}` : 'static'
  }

  // --- Analysed-region outline (Analyze §A3) ---

  private regionOutlineId: string | null = null

  /**
   * Outline the box the Analyze panel is measuring.
   *
   * Outline only, with no fill. A wash over the region would tint the
   * very values being measured, and the whole discipline of the
   * data-encoded path is that nothing decorative changes what a colour
   * means. The box says *where*; the globe still says *what*.
   */
  showRegionOutline(bounds: { n: number; s: number; w: number; e: number }): void {
    this.clearRegionOutline()
    if (!this.map) return
    const ring = boundsRing(bounds).map((p): [number, number] => [p.lon, p.lat])
    this.regionOutlineId = this.highlightRegion(
      {
        type: 'Feature',
        properties: {},
        geometry: { type: 'Polygon', coordinates: [ring] },
      } as GeoJSON.Feature,
      { color: '#4da6ff', opacity: 0 },
    )
  }

  clearRegionOutline(): void {
    if (!this.regionOutlineId) return
    this.removeHighlight(this.regionOutlineId)
    this.regionOutlineId = null
  }

  // --- Isolines (Analyze §A5) ---

  private contourId: string | null = null

  /**
   * Draw the contour set the Analyze panel extracted.
   *
   * Its own source and layer rather than `highlightRegion`, for two
   * reasons. `highlightRegion` paints one fixed colour, and a contour map
   * needs each line drawn at its own level's colour — which is a
   * data-driven `['get', 'color']` over one FeatureCollection, not a
   * source per level. And it always adds a `fill` layer, which over a
   * MultiLineString draws nothing and is pure weight.
   *
   * Line only, no fill, for the same reason `showRegionOutline` refuses
   * one: a wash over the enclosed region would tint the values being
   * measured, and on this path nothing decorative is allowed to change
   * what a colour means. A dark halo underneath keeps a pale line legible
   * over a pale part of the ramp — without it the lightest levels vanish
   * into exactly the region they are describing.
   *
   * The geometry arrives already split at the antimeridian; see
   * `datasetContours.splitAtSeam` for why drawing it unsplit puts a
   * stripe across the globe.
   */
  showContours(levels: ContourLevel[]): void {
    this.clearContours()
    if (!this.map || !this.map.isStyleLoaded() || !levels.length) return
    const data = contourSetToGeoJson(levels)
    if (!data.features.length) return

    const id = `contours-${++this.highlightCounter}`
    const sourceId = `${id}-source`
    this.map.addSource(sourceId, { type: 'geojson', data })
    const before = this.groundOverlayBefore()
    this.map.addLayer({
      id: `${id}-halo`,
      type: 'line',
      source: sourceId,
      paint: {
        'line-color': 'rgba(0, 0, 0, 0.55)',
        'line-width': 3.5,
      },
    }, before)
    this.map.addLayer({
      id: `${id}-line`,
      type: 'line',
      source: sourceId,
      paint: {
        'line-color': ['get', 'color'],
        'line-width': 1.5,
      },
    }, before)
    this.contourId = id
  }

  clearContours(): void {
    if (!this.contourId || !this.map) {
      this.contourId = null
      return
    }
    const id = this.contourId
    try { this.map.removeLayer(`${id}-line`) } catch { /* noop */ }
    try { this.map.removeLayer(`${id}-halo`) } catch { /* noop */ }
    try { this.map.removeSource(`${id}-source`) } catch { /* noop */ }
    this.contourId = null
  }

  // --- Transect picking (Analyze §A4) ---

  /** Vertices in the drawn line. Enough that the curve reads as smooth
   *  at any zoom without putting a meaningful number of points into a
   *  source that is redrawn on every drag frame. */
  private static readonly TRANSECT_LINE_VERTICES = 64

  private transectPoints: { lat: number; lon: number }[] = []
  private transectMarkers: maplibregl.Marker[] = []
  private transectLineId: string | null = null
  private transectUnsubscribe: (() => void) | null = null
  private transectOnChange: ((ends: TransectEndpoints | null) => void) | null = null

  /**
   * Arm two-point picking on the globe.
   *
   * `onChange` fires with the pair once the second point lands, again on
   * every drag of either endpoint, and with `null` when the transect is
   * cleared. Re-arming replaces any transect already on screen — one
   * line at a time, because two would need a legend to tell apart and
   * the panel only charts one.
   *
   * Dragging recomputes from a snapshot the caller already holds, so a
   * live drag costs a pure re-sample and no readback. That is why this
   * fires on `drag` rather than `dragend`.
   */
  beginTransect(onChange: (ends: TransectEndpoints | null) => void): void {
    if (!this.map) return
    this.clearTransect()
    this.transectOnChange = onChange
    const map = this.map
    const onClick = (e: maplibregl.MapMouseEvent): void => {
      // A click on the first point is not a pick: MapLibre reports a
      // click inside its canvas container as a map click, and a screen
      // reader or voice control activating the point sends one.
      const target = e.originalEvent?.target
      if (target instanceof Element && target.closest('.maplibregl-marker')) return
      this.transectPoints.push({ lat: e.lngLat.lat, lon: e.lngLat.lng })
      if (this.transectPoints.length === 1) {
        this.addTransectMarker(0)
        return
      }
      this.disarmTransectPicking()
      this.addTransectMarker(1)
      this.redrawTransectLine()
      this.emitTransect()
    }
    map.on('click', onClick)
    this.transectUnsubscribe = () => map.off('click', onClick)
  }

  /** How many points of the pair have been placed. Drives the panel's
   *  "click two points" instruction. */
  transectProgress(): number {
    return this.transectPoints.length
  }

  /** Remove the line, its endpoints, and any pending pick. */
  clearTransect(): void {
    this.disarmTransectPicking()
    for (const m of this.transectMarkers) m.remove()
    this.transectMarkers = []
    this.transectPoints = []
    if (this.transectLineId) {
      this.removeHighlight(this.transectLineId)
      this.transectLineId = null
    }
    const notify = this.transectOnChange
    this.transectOnChange = null
    notify?.(null)
  }

  private disarmTransectPicking(): void {
    this.transectUnsubscribe?.()
    this.transectUnsubscribe = null
  }

  private addTransectMarker(index: number): void {
    if (!this.map) return
    const p = this.transectPoints[index]
    const marker = new maplibregl.Marker({ color: '#ffd166', draggable: true })
      .setLngLat([p.lon, p.lat])
    const el = marker.getElement()
    el.setAttribute('aria-label', t(index === 0 ? 'viewport.marker.transectStart' : 'viewport.marker.transectEnd'))
    el.setAttribute('aria-describedby', `${this.canvasId}-pin-keys`)
    // MapLibre makes a draggable marker a button, and a screen reader
    // in browse mode keeps the arrow keys on a button, so the hint's
    // arrows moved the reading cursor and not the point. An application
    // is handed its keys. Set before `addTo`, so MapLibre keeps it.
    el.setAttribute('role', 'application')
    el.setAttribute('aria-roledescription', t('viewport.marker.roleDescription'))
    marker.addTo(this.map)
    marker.on('drag', () => {
      const at = marker.getLngLat()
      this.transectPoints[index] = { lat: at.lat, lon: at.lng }
      this.redrawTransectLine()
      this.emitTransect()
    })
    this.transectMarkers[index] = marker
  }

  private emitTransect(): void {
    if (this.transectPoints.length < 2) return
    this.transectOnChange?.({ from: this.transectPoints[0], to: this.transectPoints[1] })
  }

  /**
   * Draw the line the samples are taken along.
   *
   * Densified rather than drawn as a two-point LineString: MapLibre
   * renders a segment as a straight line in projected space, which on a
   * globe is not the great circle the samples follow. A viewer
   * comparing the chart against the line has to be looking at the same
   * path, so the geometry is subdivided along the same spherical
   * interpolation `sampleTransect` uses.
   */
  private redrawTransectLine(): void {
    if (!this.map || this.transectPoints.length < 2) return
    if (this.transectLineId) {
      this.removeHighlight(this.transectLineId)
      this.transectLineId = null
    }
    const [from, to] = this.transectPoints
    const coords = greatCirclePath(from, to, MapRenderer.TRANSECT_LINE_VERTICES)
      .map((p): [number, number] => [p.lon, p.lat])
    this.transectLineId = this.highlightRegion(
      {
        type: 'Feature',
        properties: {},
        geometry: { type: 'LineString', coordinates: coords },
      } as GeoJSON.Feature,
      { color: '#ffd166' },
    )
  }

  /** The geographic box currently in view, for "analyse what I can
   *  see". Null when the map is not up yet. */
  visibleBounds(): { n: number; s: number; w: number; e: number } | null {
    if (!this.map) return null
    const b = this.map.getBounds()
    return { n: b.getNorth(), s: b.getSouth(), w: b.getWest(), e: b.getEast() }
  }

  /**
   * Read the dataset value under a geographic point, or `null` when
   * there is nothing meaningful to report — a picture dataset, a
   * point outside a regional dataset's box, or no decoded frame yet.
   *
   * Deliberately independent of `setColorScaleDisplay`: recolouring the
   * globe must never move this number.
   */
  probeValueAt(lat: number, lon: number): ProbeReading | null {
    if (!this.probeSource || !this.probeOptions?.colorScale) return null
    // Shared across every renderer on the page: one WebGL2 context
    // total rather than one per panel. `null` means no WebGL2, in
    // which case there is no globe either, so no readout is right.
    const sampler = getSharedLumaSampler()
    if (!sampler) return null
    return probeDatasetValue(
      lat, lon, this.probeSource, (s, uv) => sampler.sample(s, uv), this.probeOptions)
  }

  /**
   * What the volume shows at a point of the canvas, in CSS pixels from
   * its top left (`VolumePass.pick`): a voxel, `null` where it shows
   * none, or `'unread'`. Over a tilted, exaggerated volume the surface
   * point under the pointer is behind the smoke being pointed at,
   * hundreds of kilometres away at 50× and 50° of tilt, so the readout
   * marches the pixel's ray instead (`docs/VOLUMETRIC_DATA_PLAN.md`
   * Part 6). A failure is logged once a volume and reads as `'unread'`:
   * the surface's reading there would be of somewhere else. A point off
   * the canvas reads nothing: a finger dragged off the globe is still
   * reported, at the touch's centroid, by the element it started on.
   * `'pending'` while the texels the ray needs are on their way from the
   * GPU (Phase 4e-3): the layer says when they land
   * (`onVolumeReadsLanded`), and the same point reads then.
   */
  probeVolumeAt(point: { x: number; y: number }): VolumeReadoutResult {
    const map = this.map
    const layer = this.earthLayer
    if (!map || !layer || !this.volume) return null
    const canvas = map.getCanvas()
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    if (!(w > 0 && h > 0)) return null
    if (!(point.x >= 0 && point.x <= w && point.y >= 0 && point.y <= h)) return null
    try {
      return layer.pickVolume((2 * point.x) / w - 1, 1 - (2 * point.y) / h)
    } catch (e) {
      if (!this.volumePickFailed) logger.warn('[MapRenderer] volume readout failed:', e)
      this.volumePickFailed = true
      return 'unread'
    }
  }

  /** Detach the lat/lng handlers registered by `setLatLngCallbacks`. */
  clearLatLngCallbacks(): void {
    this.latLngUnsubscribe?.()
    this.latLngUnsubscribe = null
    this.refreshVolumeKeys()
  }

  /** The mark at the center of the view while a keyboard reading taken
   *  there is the one shown. Hidden from assistive technology, which
   *  hears the reading itself; made on first use. */
  private centerMark: HTMLElement | null = null
  private showCenterMark(shown: boolean): void {
    if (!shown) {
      if (this.centerMark) this.centerMark.hidden = true
      return
    }
    const container = (this.map as { getContainer?: () => HTMLElement } | null)?.getContainer?.()
    if (!container) return
    if (!this.centerMark) {
      const mark = document.createElement('div')
      mark.className = 'volume-center-mark'
      mark.setAttribute('aria-hidden', 'true')
      this.centerMark = mark
    }
    if (this.centerMark.parentElement !== container) container.appendChild(this.centerMark)
    this.centerMark.hidden = false
  }

  /**
   * Whether the pointer is actually over the globe.
   *
   * On a globe projection MapLibre still unprojects points in the
   * empty space around the sphere, so `e.lngLat` alone is not a test.
   * Re-projecting the returned coordinate and comparing against the
   * original screen point is: for a point off the sphere the round
   * trip does not come back where it started.
   */
  private isPointerOnGlobe(e: { point: { x: number; y: number }; lngLat: maplibregl.LngLatLike }): boolean {
    const map = this.map
    if (!map) return false
    try {
      const back = map.project(e.lngLat)
      const dx = back.x - e.point.x
      const dy = back.y - e.point.y
      return dx * dx + dy * dy < ON_GLOBE_TOLERANCE_PX * ON_GLOBE_TOLERANCE_PX
    } catch {
      return false
    }
  }

  // --- Custom layers (for Phase 1+) ---

  /** Add a custom layer (e.g. day/night blend, clouds); with no
   *  `beforeId`, below the volume, as every ground overlay goes. */
  addCustomLayer(layer: CustomLayerInterface, beforeId?: string): void {
    this.map?.addLayer(layer as unknown as maplibregl.LayerSpecification, beforeId ?? this.groundOverlayBefore())
  }

  /**
   * Where a layer drawn on the ground goes: below the volume's layer,
   * which is the last of the globe's. A volume writes no depth, so its
   * layer is last for the stars' sake, and anything on the ground that a
   * column covers on screen lies behind the column; added on top, a
   * region outline or a contour would be drawn over smoke standing in
   * front of it. `undefined` (the top) before the globe's layers exist.
   */
  private groundOverlayBefore(): string | undefined {
    const id = this.earthLayer ? (this.earthLayer.volumeLayer as { id: string }).id : null
    return id && this.map?.getLayer(id) ? id : undefined
  }

  // --- Canvas description ---

  /**
   * Make the canvas say what it is and how to drive it.
   *
   * MapLibre makes the canvas focusable and gives it the arrow keys
   * (move), plus and minus (zoom) and Shift with the arrows (turn,
   * tilt). It was marked `role="img"`, a picture, so a screen reader
   * kept those keys for itself and said nothing about them:
   * `application` hands them to the map, the role description says
   * what it is, and the key hint is read after the name. The name is
   * the panel's own, set through `setCanvasDescription` by whoever
   * knows what the panel shows (`viewportManager`). The catalog's flat
   * map gets the same, worded as a map.
   *
   * The role stays on the canvas, which has no children: on the
   * container it would swallow the markers and popups beside it.
   * The hints are `hidden`, which `aria-describedby` still reads,
   * so browse mode does not read them again as stray paragraphs.
   * The transect's ends get theirs here too: MapLibre moves a
   * draggable marker with the arrow keys, and says nothing of it.
   */
  private describeCanvas(container: HTMLElement): void {
    if (!this.map) return
    const canvas = this.map.getCanvas()
    const flat = this.projection === 'mercator'
    canvas.id = this.canvasId
    canvas.setAttribute('role', 'application')
    canvas.setAttribute('aria-roledescription', t(flat ? 'viewport.map.roleDescription' : 'viewport.globe.roleDescription'))
    canvas.setAttribute('aria-label', t(flat ? 'viewport.map.label' : 'viewport.globe.earth'))
    const hint = (id: string, text: string): HTMLElement => {
      const el = document.createElement('p')
      el.id = id
      el.hidden = true
      el.textContent = text
      container.appendChild(el)
      this.keyHints.push(el)
      return el
    }
    canvas.setAttribute(
      'aria-describedby',
      hint(`${this.canvasId}-keys`, t(flat ? 'viewport.map.keyHint' : 'viewport.globe.keyHint')).id,
    )
    if (!flat) {
      hint(`${this.canvasId}-pin-keys`, t('viewport.marker.moveHint'))
      // Joins the canvas's description while a 3D layer is drawn
      // (`describeVolumeKeys`).
      hint(`${this.canvasId}-volume-keys`, t('viewport.globe.volumeKeyHint'))
    }
  }

  /**
   * Put the 3D layer's key hint into the canvas's description while a
   * volume is drawn on a globe whose readout is bound, and take it out
   * otherwise: the keyboard reads the center of the view only then
   * (`setLatLngCallbacks`, the primary panel's alone), and nothing on
   * screen says so to someone who cannot see the readout strip.
   */
  private refreshVolumeKeys(): void {
    this.describeVolumeKeys(this.volumeState() === 'ready' && this.latLngUnsubscribe !== null)
  }

  private describeVolumeKeys(shown: boolean): void {
    const id = `${this.canvasId}-volume-keys`
    if (!this.keyHints.some((el) => el.id === id)) return
    const canvas = this.map?.getCanvas()
    if (!canvas) return
    const ids = (canvas.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((x) => x && x !== id)
    if (shown) ids.push(id)
    canvas.setAttribute('aria-describedby', ids.join(' '))
  }

  /** The canvas's accessible name, read before its role description
   *  and key hint. Unchanged text is not rewritten, so a caller can
   *  set it on every refresh without a screen reader re-reading it. */
  setCanvasDescription(text: string): void {
    const canvas = this.map?.getCanvas()
    if (canvas && canvas.getAttribute('aria-label') !== text) canvas.setAttribute('aria-label', text)
  }

  // --- Dataset overlays (Spike B) ---

  /**
   * Display an equirectangular image on the globe via custom layer sphere.
   * Uses proper equirectangular UV mapping — no Mercator distortion, full
   * pole coverage.
   */
  /**
   * Phase 3e: hide vs keep the base raster layers based on the
   * dataset's overlay options.
   *
   *   Earth + no bbox       hide (the dataset's full-equirectangular
   *                              projection covers every pixel)
   *   Earth + bbox          show (shader discards outside the box;
   *                              base tiles fill the rest of the globe)
   *   non-Earth (any case)  hide (Earth's blue/black marble are the
   *                              wrong textures for Mars / Moon / Sun /
   *                              etc.; we render the dataset on a
   *                              clean sphere until 3f bundles
   *                              per-body surface textures)
   *
   * Returns void; callers use it as a single source of truth for
   * "what should the base look like behind this dataset?". */
  private applyBaseLayerVisibility(options: DatasetOverlayOptions | undefined): void {
    const earth = isEarthBody(options?.celestialBody)
    const showBase = earth && Boolean(options?.boundingBox)
    const visibility = showBase ? 'visible' : 'none'
    try { this.map?.setLayoutProperty('blue-marble-layer', 'visibility', visibility) } catch { /* noop */ }
    try { this.map?.setLayoutProperty('black-marble-layer', 'visibility', visibility) } catch { /* noop */ }
  }

  updateTexture(
    texture: HTMLCanvasElement | HTMLImageElement,
    options?: DatasetOverlayOptions,
  ): void {
    if (!this.earthLayer) {
      // Buffer until the earth layer is created on map 'load'
      this.pendingTexture = texture
      this.pendingVideo = null
      this.pendingDatasetOptions = options ?? null
      return
    }
    this.earthLayer.setDatasetTexture(texture, options)
    this.probeSource = texture
    this.probeOptions = options ?? null
    this.applyBaseLayerVisibility(options)
    logger.info('[MapRenderer] Dataset overlay set via custom layer sphere')
  }

  /**
   * Display an equirectangular video on the globe via custom layer sphere.
   * The render loop updates the texture from the video element each frame.
   * Returns a lightweight handle for playback controller compatibility.
   */
  setVideoTexture(video: HTMLVideoElement, options?: DatasetOverlayOptions): VideoTextureHandle {
    if (this.earthLayer) {
      this.earthLayer.setDatasetVideo(video, options)
      this.probeSource = video
      this.probeOptions = options ?? null
      this.applyBaseLayerVisibility(options)
      logger.info('[MapRenderer] Video dataset set via custom layer sphere')
    } else {
      // Buffer until the earth layer is created on map 'load'
      this.pendingVideo = video
      this.pendingTexture = null
      this.pendingDatasetOptions = options ?? null
    }
    const earthLayer = this.earthLayer
    let pending = false
    return {
      get needsUpdate() { return pending },
      set needsUpdate(v: boolean) {
        pending = v
        if (v) { earthLayer?.requestVideoUpdate(); pending = false }
      },
      dispose() {},
    }
  }

  /**
   * Playhead of the frame currently in this panel's dataset texture, or
   * `null` when none has been uploaded.
   *
   * What the globe is *showing*, as opposed to what its video element
   * reports. The two diverge whenever an upload is skipped, which is
   * precisely the case a sibling-alignment check has to catch.
   */
  getUploadedFrameTime(): number | null {
    return this.earthLayer?.getUploadedFrameTime() ?? null
  }

  // --- Earth materials ---

  /** Wait for the earth tile layer's textures (night lights, specular, clouds) to load. */
  async loadDefaultEarthMaterials(onProgress?: (fraction: number) => void): Promise<void> {
    // Wait for earth layer to be created (it's added on map 'load')
    if (!this.earthLayer) {
      logger.debug('[MapRenderer] loadDefaultEarthMaterials: waiting for earth layer...')
      // Generous timeout: in multi-viewport mode four maps compete for
      // bandwidth and the primary's `load` event can take >10s on
      // mobile Safari. 30s keeps the poll bounded without being
      // fatal for slow connections.
      const EARTH_LAYER_TIMEOUT_MS = 30_000
      await new Promise<void>((resolve, reject) => {
        const start = Date.now()
        const check = () => {
          if (this.earthLayer) return resolve()
          if (!this.map || Date.now() - start > EARTH_LAYER_TIMEOUT_MS) {
            return reject(new Error('[MapRenderer] Timed out waiting for earth layer'))
          }
          setTimeout(check, 50)
        }
        check()
      })
    }
    logger.debug('[MapRenderer] loadDefaultEarthMaterials: earth layer found, waiting for textures...')
    onProgress?.(0.2)
    await this.earthLayer!.ready
    logger.debug('[MapRenderer] loadDefaultEarthMaterials: textures ready')
    onProgress?.(1)
  }

  /** Hide earth effects (day/night, city lights, specular, clouds) when a dataset is active. */
  removeNightLights(): void {
    this.earthLayer?.setVisible(false)
    // Also hide the atmosphere glow since it conflicts with dataset overlays
    this.earthEffectsShown = false
    this.applySkyGlow()
  }

  /** Update sun direction and re-show the earth tile layer + atmosphere. */
  enableSunLighting(lat: number, lng: number): void {
    this.earthLayer?.clearDatasetTexture()
    this.probeSource = null
    this.probeOptions = null
    this.earthLayer?.setVisible(true)
    this.earthLayer?.setSunPosition(lat, lng)
    // Restore tile bases (may have been hidden for dataset overlay)
    this.showBaseLayers()
    // Restore atmosphere glow (may have been hidden for dataset overlay)
    this.earthEffectsShown = true
    this.applySkyGlow()
  }

  /**
   * The ground under a published 3D volume once it replaces its 2D map:
   * the base imagery, as around any regional dataset, and none of the
   * Earth's own effects (day and night, city lights, sun glint, clouds),
   * which no dataset is drawn over. Those show the viewer's present, the
   * sun by today's clock and the live cloud feed, not the forecast hour's
   * sky, and pale clouds read as thin smoke (the maintainer, 2026-12-21).
   * The 2D map's texture and probe go with it, so the readout reads only
   * what is drawn. The volume has a layer of its own, and draws the same
   * whether or not the earth layer draws anything.
   */
  showVolumeGround(): void {
    this.earthLayer?.clearDatasetTexture()
    this.probeSource = null
    this.probeOptions = null
    this.earthLayer?.setVisible(false)
    this.showBaseLayers()
    this.earthEffectsShown = false
    this.applySkyGlow()
  }

  /** Blue Marble and Black Marble on: the Earth's look, and the ground
   *  around a regional dataset or under a published volume. */
  private showBaseLayers(): void {
    try { this.map?.setLayoutProperty('blue-marble-layer', 'visibility', 'visible') } catch { /* noop */ }
    try { this.map?.setLayoutProperty('black-marble-layer', 'visibility', 'visible') } catch { /* noop */ }
  }

  /**
   * MapLibre's atmosphere glow, shown only over the Earth's own effects
   * and never with a volume. The glow draws after every layer and
   * integrates its own 100 km shell, so over a volume it would wash the
   * foot of each column rising past the limb and not the rest: the seam
   * drawing the volume after the earth layer's atmosphere avoids. That
   * layer's own halo stays under the dev fixture's volume; under a
   * published one the layer draws nothing (`showVolumeGround`).
   */
  private applySkyGlow(): void {
    const on = this.earthEffectsShown && !this.volume
    try {
      this.map?.setSky({
        'atmosphere-blend': on ? (SKY_GLOW as unknown as number) : 0,
      })
    } catch { /* noop */ }
  }

  // --- Volume (docs/VOLUMETRIC_DATA_PLAN.md Part 4) ---

  /**
   * Show a volume on this globe, or none, at `view` or the view its
   * layout opens at (`volumeViewFor`). Held until the globe's layer
   * exists, as a dataset is.
   *
   * `onState` hears this volume's `VolumeState` each time it moves, and
   * may hear it from inside this call (a pass that fails at once) or
   * from inside the layer's draw. So it only notes the state: an owner
   * that acts on it, by setting another volume or dropping this one,
   * does so after the call has returned (`main.ts` defers to a
   * microtask).
   */
  setVolume(spec: VolumeSpec | null, view?: VolumeView, onState?: (state: VolumeState) => void): void {
    this.volume = spec ? { spec, view: { ...(view ?? volumeViewFor(spec.layout)) } } : null
    this.pendingVolumeFrame = null
    // A reading of the last volume, or taken at the center over it,
    // says nothing of this one.
    this.latLngVolumeChanged?.()
    this.showCenterMark(false)
    this.lastVolumeStep = undefined
    // A readout that failed on the last volume says nothing of this one.
    this.volumePickFailed = false
    // The last volume's listener hears nothing of this one, not even
    // its going; this one's hears a failure the layer reports at once.
    this.volumeStateListener = spec ? onState ?? null : null
    this.volumeStateTold = 'none'
    // A globe whose context was lost builds nothing new, and lets go of
    // what it had: the volume is held here, `volumeState` says `failed`,
    // and the listener hears it below.
    if (this.earthLayer) {
      if (this.volume && !this.graphicsLost) this.earthLayer.setVolumeView(this.volume.view)
      this.earthLayer.setVolume(this.graphicsLost ? null : spec)
    }
    this.applySkyGlow()
    this.tellVolumeState()
    // Told nothing when the state stays `none` (a volume dropped from
    // a globe that never drew it), so the hint is checked here too.
    this.refreshVolumeKeys()
  }

  /**
   * Where this globe's volume stands (`VolumeState`): `failed` on a
   * globe whose context was lost, whatever the layer last said, since
   * the layer is not rebuilt; `building` while the layer does not exist
   * yet. The owner withholds a volume's chip until it is `ready`.
   */
  volumeState(): VolumeState {
    if (!this.volume) return 'none'
    if (this.graphicsLost) return 'failed'
    return this.earthLayer?.volumeState() ?? 'building'
  }

  /** Tell the volume's owner its state, when it moved. */
  private tellVolumeState(): void {
    const state = this.volumeState()
    if (state === this.volumeStateTold) return
    this.volumeStateTold = state
    this.refreshVolumeKeys()
    this.volumeStateListener?.(state)
  }

  /** Forget the timestep the volume's atlas is assembling, as its
   *  frames' source seeks (`VolumeAtlas.reset`). */
  resetVolumeAssembly(): void {
    this.earthLayer?.resetVolumeAssembly()
  }

  /** Offer the volume one decoded frame (`EarthTileLayerControl.addVolumeFrame`). */
  addVolumeFrame(source: VolumeFrameSource): VolumeFrameResult {
    if (!this.volume) return null
    if (this.graphicsLost) return { kind: 'skip', reason: 'context-lost' }
    if (!this.earthLayer) {
      this.pendingVolumeFrame = source
      return { kind: 'held' }
    }
    const result = this.earthLayer.addVolumeFrame(source)
    if (result?.kind === 'copy' && result.completes) {
      // A timestep with no header (one frame each) is new every time.
      if (result.step === null || result.step !== this.lastVolumeStep) this.latLngVolumeRedrawn?.()
      this.lastVolumeStep = result.step
    }
    return result
  }

  /** How the volume is drawn; ignored with no volume. */
  setVolumeView(view: VolumeView): void {
    if (!this.volume) return
    const before = this.volume.view
    this.volume.view = { ...view }
    if (!this.graphicsLost) this.earthLayer?.setVolumeView(view)
    if (!sameVolumeView(before, view)) this.latLngVolumeRedrawn?.()
  }

  /** Whether the camera is tilted enough to show heights. */
  isTilted(): boolean {
    return (this.map?.getPitch() ?? 0) >= VOLUME_TILTED_FROM_DEG
  }

  /** Call `listener` whenever the camera comes to rest, by gesture, ease
   *  or a sibling panel's lockstep, so a control showing the tilt can
   *  stay current; returns an unsubscribe. `moveend` rather than
   *  `pitchend`, which a lockstep `jumpTo` does not fire. */
  onTiltChange(listener: () => void): () => void {
    const map = this.map
    if (!map) return () => {}
    map.on('moveend', listener)
    return () => map.off('moveend', listener)
  }

  /** Ease between flat and the pitch a volume is seen at, keeping the
   *  rest of the camera (MapLibre's tilt gestures are not discoverable). */
  setTilted(tilted: boolean): void {
    this.easeVolumeCamera({ pitch: tilted ? VOLUME_PITCH_DEG : 0, duration: 1200 })
  }

  /**
   * Bring a volume into view. Flat, the camera eases to its box at about
   * 50° pitch. A viewer who has already tilted keeps their pitch, and the
   * camera moves only if the box's middle is not on screen, so a second
   * volume elsewhere on the globe is still found. A box a hemisphere wide
   * or tall is framed by tilting alone. `box` is the layout's (`w > e`
   * crosses the antimeridian).
   */
  frameVolume(box: { n: number; s: number; w: number; e: number }): void {
    const map = this.map
    if (!map) return
    const tilted = this.isTilted()
    const width = box.e > box.w ? box.e - box.w : box.e + 360 - box.w
    const wholeGlobe = width >= VOLUME_WHOLE_GLOBE_DEG.width || box.n - box.s >= VOLUME_WHOLE_GLOBE_DEG.height
    const fit = wholeGlobe || (tilted && this.boxCentreOnScreen(box, width)) ? null : this.fitBox(box)
    if (tilted && !fit) return
    this.easeVolumeCamera({ ...fit, pitch: tilted ? map.getPitch() : VOLUME_PITCH_DEG, duration: 2500 })
  }

  /** The camera that fits `box` at the current bearing, zoomed out for
   *  the tilt, or `null` where the panel is too small to fit anything:
   *  MapLibre's globe fit throws rather than returning nothing there. */
  private fitBox(box: { n: number; s: number; w: number; e: number }): { center: maplibregl.LngLatLike; zoom: number } | null {
    const map = this.map!
    const el = map.getContainer()
    const padding = Math.min(40, el.clientWidth / 8, el.clientHeight / 8)
    if (el.clientWidth - 2 * padding < 16 || el.clientHeight - 2 * padding < 16) return null
    const east = box.w > box.e ? box.e + 360 : box.e
    let camera: ReturnType<MaplibreMap['cameraForBounds']>
    try {
      camera = map.cameraForBounds([[box.w, box.s], [east, box.n]], { padding, bearing: map.getBearing() })
    } catch {
      return null
    }
    if (!camera?.center || camera.zoom === undefined) return null
    return { center: camera.center, zoom: camera.zoom - VOLUME_PITCH_ZOOM_MARGIN }
  }

  /** Whether the middle of `box` is on this side of the globe and inside
   *  the panel. */
  private boxCentreOnScreen(box: { n: number; s: number; w: number }, width: number): boolean {
    const map = this.map!
    const lat = (box.n + box.s) / 2
    const lon = box.w + width / 2
    const c = map.getCenter()
    const rad = Math.PI / 180
    const cosAngle =
      Math.sin(lat * rad) * Math.sin(c.lat * rad) + Math.cos(lat * rad) * Math.cos(c.lat * rad) * Math.cos((lon - c.lng) * rad)
    if (cosAngle < Math.cos(70 * rad)) return false
    const p = map.project([lon > 180 ? lon - 360 : lon, lat])
    const el = map.getContainer()
    return p.x >= 0 && p.x <= el.clientWidth && p.y >= 0 && p.y <= el.clientHeight
  }

  /**
   * A volume's camera move, kept from auto-rotation: its 10 s tick eases
   * the centre alone, which would stop this move partway and leave the
   * pitch there (and the 10° rule would then read it as the viewer's).
   * The tick is held until the move ends and rotation picks up from
   * there; a drag during it stops rotation as any drag does.
   */
  private easeVolumeCamera(options: maplibregl.EaseToOptions): void {
    const map = this.map
    if (!map) return
    if (this.autoRotating && this.autoRotateInterval !== null) {
      clearInterval(this.autoRotateInterval)
      this.autoRotateInterval = null
      // Ends the rotation's ease now, so its `moveend` is not taken for ours.
      map.stop()
      map.once('moveend', () => {
        if (this.autoRotating && this.map === map && this.autoRotateInterval === null) this.startAutoRotate()
      })
    }
    map.easeTo(options)
  }

  /** Clear sun override — reverts to real-time sun position.
   *  Does NOT re-show the earth layer; enableSunLighting() handles that. */
  disableSunLighting(): void {
    this.earthLayer?.clearSunOverride()
  }

  /** Clouds are loaded by the earth tile layer automatically. Report complete. */
  async loadCloudOverlay(_url: string, _onProgress?: (fraction: number) => void): Promise<void> {
    _onProgress?.(1)
  }

  /** Cloud removal is handled by the earth tile layer. */
  removeCloudOverlay(): void {
    // Phase 1
  }

  // --- View context for LLM ---

  /**
   * Query the current viewport state and visible geographic features.
   * Returns a structured object the LLM can use for richer context.
   */
  /** Extract unique feature names from a source layer, filtered to the viewport bounds.
   *  Only considers Point features to avoid false positives from off-screen geometry. */
  private queryNamesInBounds(sourceLayer: string, bounds: maplibregl.LngLatBounds, classFilter?: string): string[] {
    if (!this.map) return []
    const names: string[] = []
    const seen = new Set<string>()
    try {
      const features = this.map.querySourceFeatures('openmaptiles', { sourceLayer })
      for (const f of features) {
        // Only process Point features — LineString/Polygon can extend far off-screen
        if (f.geometry.type !== 'Point') continue
        if (classFilter && f.properties?.class !== classFilter) continue
        const name = (f.properties?.['name:latin'] ?? f.properties?.name) as string | undefined
        if (!name || seen.has(name)) continue
        const [lng, lat] = f.geometry.coordinates
        if (lat < bounds.getSouth() || lat > bounds.getNorth()) continue
        const w = bounds.getWest(), e = bounds.getEast()
        if (w <= e ? (lng < w || lng > e) : (lng < w && lng > e)) continue
        seen.add(name)
        names.push(name)
      }
    } catch { /* source may not be loaded yet */ }
    return names
  }

  getViewContext(): MapViewContext | null {
    if (!this.map) return null
    const center = this.map.getCenter()
    const bounds = this.map.getBounds()

    // Use querySourceFeatures so results are available regardless of label visibility
    const visibleCountries = this.queryNamesInBounds('place', bounds, 'country')
    const visibleOceans = this.queryNamesInBounds('water_name', bounds)

    return {
      center: { lat: center.lat, lng: center.lng },
      zoom: this.map.getZoom(),
      bearing: this.map.getBearing(),
      pitch: this.map.getPitch(),
      bounds: {
        west: bounds.getWest(),
        south: bounds.getSouth(),
        east: bounds.getEast(),
        north: bounds.getNorth(),
      },
      visibleCountries,
      visibleOceans,
    }
  }

  // --- GeoJSON region highlighting ---

  private highlightCounter = 0

  /**
   * Highlight a GeoJSON region on the map.
   * Returns the layer ID for later removal.
   */
  highlightRegion(geojson: GeoJSON.GeoJSON, options?: { color?: string; opacity?: number }): string | null {
    if (!this.map || !this.map.isStyleLoaded()) return null
    const id = `highlight-${++this.highlightCounter}`
    const sourceId = `${id}-source`
    this.map.addSource(sourceId, { type: 'geojson', data: geojson })
    const before = this.groundOverlayBefore()
    this.map.addLayer({
      id: `${id}-fill`,
      type: 'fill',
      source: sourceId,
      paint: {
        'fill-color': options?.color ?? 'rgba(77, 166, 255, 0.3)',
        'fill-opacity': options?.opacity ?? 0.3,
      },
    }, before)
    this.map.addLayer({
      id: `${id}-outline`,
      type: 'line',
      source: sourceId,
      paint: {
        'line-color': options?.color ?? '#4da6ff',
        'line-width': 2,
      },
    }, before)
    return id
  }

  /** Remove a highlighted region by its ID. */
  removeHighlight(id: string): void {
    if (!this.map) return
    try { this.map.removeLayer(`${id}-fill`) } catch { /* noop */ }
    try { this.map.removeLayer(`${id}-outline`) } catch { /* noop */ }
    try { this.map.removeSource(`${id}-source`) } catch { /* noop */ }
  }

  /** Remove all highlighted regions. */
  clearHighlights(): void {
    if (!this.map) return
    for (let i = 1; i <= this.highlightCounter; i++) {
      this.removeHighlight(`highlight-${i}`)
    }
    this.highlightCounter = 0
  }

  // --- Disposal ---

  /**
   * Remove the map and clean up resources. MapLibre's `map.remove()`
   * tears down its internal DOM inside the caller-provided container,
   * but leaves the container element itself intact — ViewportManager
   * owns the container lifecycle.
   *
   * If this was the active (primary) renderer, clears the singleton
   * slot so screenshotService doesn't hand out a disposed reference.
   */
  dispose(): void {
    this.stopAutoRotate()
    for (const el of this.keyHints) el.remove()
    this.keyHints = []
    this.centerMark?.remove()
    this.centerMark = null
    // A panel can be torn down (a 4→1 layout change) before the style
    // ever settles, and a pending deadline would then build layers on a
    // removed map.
    if (this.styleDeadline) {
      clearTimeout(this.styleDeadline)
      this.styleDeadline = null
    }
    // Before map.remove(): the unsubscribe closures capture `map`, so
    // dropping the reference first would strand the handlers.
    this.clearLatLngCallbacks()
    this.clearTransect()
    this.clearRegionOutline()
    this.clearContours()
    // The probe sampler is page-shared and deliberately NOT disposed
    // here — other panels may still be using it, and tearing down its
    // context would take their readouts with it. Dropping the source
    // is enough: probeValueAt returns early without it.
    this.probeSource = null
    this.probeOptions = null
    // A held frame (a `VideoFrame`, a plane) would otherwise stay
    // reachable for as long as anything holds this renderer.
    this.volume = null
    this.pendingVolumeFrame = null
    this.volumeStateListener = null
    if (this.map) {
      this.map.remove()
      this.map = null
    }
    this.container = null
    if (activeRenderer === this) {
      activeRenderer = null
    }
  }
}
