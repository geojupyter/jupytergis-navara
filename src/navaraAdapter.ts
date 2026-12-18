import {
  getUnsupportedReason,
  loadFile,
  markerIcon,
  throttle,
  VIEWPORT_SYNC_INTERVAL,
  type ClientPointer,
  type IDrawToolAdapter,
  type IMapAdapter,
  type IMapAdapterCallbacks,
  type IMapAdapterOptions,
  type IMapProjection,
} from '@jupytergis/base';
import type {
  IGrammarSymbologyState,
  IHillshadeLayer,
  IIdentifiedFeature,
  IJGISLayer,
  IJGISOptions,
  IJGISSource,
  IJupyterGISModel,
  IMarkerSource,
  IRasterSource,
  IStorySegmentLayer,
  ITerrainLayer,
  IVectorLayer,
  IVectorTileSource,
  JgisCoordinates,
} from '@jupytergis/schema';
import { JSONExt, type ReadonlyJSONValue } from '@lumino/coreutils';
import ThreeView, {
  type Layer,
  type LayerDescription,
  type Source,
  type SourceDescription,
  Color,
  geodeticToVector3,
  TERRARIUM_ELEVATION_DECODER,
  vector3ToGeodetic,
} from '@navaramap/three';
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from '@navaramap/three-default-plugin';
import type {
  Feature as GeoJSONFeature,
  FeatureCollection,
  Geometry,
} from 'geojson';
import { ToneMappingMode } from 'postprocessing';
import proj4 from 'proj4';
import { Vector3 } from 'three';

import { NAVARA_FEATURES } from './features';
import {
  grammarFields,
  grammarToNavaraLayers,
  type INavaraVectorLayerSpec,
} from './grammarToNavara';

const EARTH_CIRCUMFERENCE = 40075016.686;
const TILE_SIZE = 512;
const ELLIPSOID_ID = 'navara:ellipsoid';

interface ILayerStyle {
  visible: boolean;
  opacity: number;
}

interface IDesiredEntry {
  id: string;
  /** The layer and source models it was built from, minus `style`. */
  snapshot: ReadonlyJSONValue;
  style: ILayerStyle;
}

interface IBuiltEntry extends IDesiredEntry {
  handles: Layer[];
  /** Applies a new style in place; layers without it are rebuilt instead. */
  setStyle?: (style: ILayerStyle) => void;
}

/** Layers whose visibility and opacity Navara can change in place. */
const STYLABLE_LAYERS = new Set([
  'RasterLayer',
  'VectorLayer',
  'VectorTileLayer',
]);

/** GeoJSON with more features than this gets a tiled index (simplified when zoomed out). */
const TILED_GEOJSON_FEATURES = 2000;

/** Degrees of longitude the view moves before the sun follows it. */
const SUN_FOLLOW_DEGREES = 30;

const noop = () => {
  // Drawing is not supported by Navara yet.
};

const NOOP_DRAW_TOOL: IDrawToolAdapter = {
  get currentDrawLayerId() {
    return undefined;
  },

  get currentDrawSourceId() {
    return undefined;
  },

  handleGeometryTypeChange: noop,
  enterLayer: noop,
  leaveDrawMode: noop,
  deleteAtCoordinate: () => false,
  deleteSelectedFeatures: () => false,
  toggleDeleteMode: noop,
  getFeatureAtCoordinate: () => undefined,
  updateFeatureAttributes: () => false,
  hasFeatureAtCoordinate: () => false,
  setDrawLayerId: noop,
  handleViewProjectionChanged: noop,
};

/**
 * Experimental 3D globe renderer backed by Navara.
 *
 * Layers are kept in Navara in document order (terrain first). Navara has no
 * way to reorder layers, so any change rebuilds the stack from the first
 * layer that differs, and leaves the layers below it alone.
 */
export class NavaraAdapter implements IMapAdapter {
  constructor(model: IJupyterGISModel) {
    this._model = model;
  }

  async initialize(
    target: HTMLElement,
    options: IMapAdapterOptions,
  ): Promise<void> {
    const {
      lonLat = [0, 0],
      zoom = 1,
      rotation = 0,
      pitch = 0,
      mainViewId,
      callbacks,
      loggerRegistry,
    } = options;

    this._target = target;
    this._callbacks = callbacks;
    this._mainViewId = mainViewId;
    this._loggerRegistry = loggerRegistry;

    // Navara appends a plain canvas; keep it under the panels MainView
    // renders in the same element.
    this._container = document.createElement('div');
    this._container.className = 'jgis-navara-container';
    target.prepend(this._container);

    this._view = new ThreeView<DefaultDescriptions>({
      container: this._container,
      disableAutoResize: true,
    });
    const defaultPlugin = new DefaultPlugin();
    this._view.addPlugin(defaultPlugin);
    await this._view.init();
    // Keep the sky and sun but not the haze, so map colours match the legend.
    const scene = defaultPlugin.addDefaultPhotorealScene();
    scene.aerialPerspective.delete();
    scene.toneMapping.update({
      toneMapping: { mode: ToneMappingMode.NEUTRAL },
    });
    this._view.addLight({ ambient: { intensity: 1 } });
    this._view.globe.color = new Color().setStyle('#9fb4c7');

    // A 0px size (e.g. while a story layout swaps) leaves render targets of
    // mismatched sizes and the canvas blank, so skip it.
    this._resizeObserver = new ResizeObserver(() => {
      const { clientWidth, clientHeight } = target;
      if (clientWidth > 0 && clientHeight > 0) {
        this._view.resize(clientWidth, clientHeight, this._view.pixelRatio);
      }
    });
    this._resizeObserver.observe(target);

    // The engine camera only exists after the first frame; setCamera before
    // that is ignored.
    await new Promise<void>((resolve) =>
      this._view.once('postRender', () => resolve()),
    );
    await this._setCamera(lonLat[0], lonLat[1], zoom, rotation, pitch);
    this._setNoonAt(lonLat[0]);
    this._setupViewEvents();

    await this._scheduleSync();
  }

  destroy(): void {
    this.unregisterMap();
    this._resizeObserver?.disconnect();
    this._view?.dispose();
    this._container?.remove();
  }

  private _setupViewEvents(): void {
    const syncViewport = throttle(() => {
      if (this._model.localState?.remoteUser) {
        return;
      }
      const view = this._readView();
      this._model.syncViewport(
        {
          coordinates: { x: view.lng, y: view.lat },
          zoom: view.zoom,
          extent: this._extentAround(view.lng, view.lat, view.zoom),
        },
        this._mainViewId,
      );
    }, VIEWPORT_SYNC_INTERVAL);

    this._view.camera.on('move', () => {
      this._callbacks?.onClientPointerPositionChanged?.();
      syncViewport();
    });

    this._view.camera.on('moveend', () => {
      const view = this._readView();
      const extent = this._extentAround(view.lng, view.lat, view.zoom);
      this._model.setOptions({
        ...this._model.getOptions(),
        latitude: view.lat,
        longitude: view.lng,
        zoom: view.zoom,
        bearing: view.bearing,
        pitch: view.pitch,
        projection: 'EPSG:3857',
        extent: [
          ...proj4('EPSG:4326', 'EPSG:3857', [extent[0], extent[1]]),
          ...proj4('EPSG:4326', 'EPSG:3857', [extent[2], extent[3]]),
        ],
      });
      this._model.updateBboxSignal.emit(extent);
      this._setNoonAt(view.lng);
      this._callbacks?.onScaleChange?.(this._scaleForZoom(view.zoom, view.lat));
    });

    this._view.on('postRender', () => {
      this._callbacks?.onPostRender?.();
    });

    this._view.on('pointermove', (event) => {
      const position = this._geodeticFromEcef(event.map);
      this._lastPointerCoord = position;
      this._syncPointer(position);
    });

    this._view.on('pointerleave', () => {
      this._lastPointerCoord = null;
      this._syncPointer(null);
    });

    this._view.on('featureClick', (info) => {
      this._identify(info?.layerId, info?.properties);
    });

    this._view.canvas.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      this._callbacks?.onContextMenu?.(event, this._lastPointerCoord);
    });
  }

  private _syncPointer = throttle((coordinates: number[] | null) => {
    this._model.syncPointer(
      coordinates
        ? { coordinates: { x: coordinates[0], y: coordinates[1] } }
        : undefined,
    );

    if (!coordinates) {
      this._callbacks?.onCursorChange?.(null);
      return;
    }

    const [x, y] = proj4('EPSG:4326', 'EPSG:3857', coordinates);
    this._callbacks?.onCursorChange?.({ x, y, unit: 'm' });
  });

  private _identify(
    navaraLayerId: string | undefined,
    properties: Record<string, unknown> | undefined,
  ): void {
    if (this._model.currentMode !== 'identifying') {
      return;
    }

    const selected =
      this._model.sharedModel.awareness.getLocalState()?.selected?.value;
    const layerId = selected ? Object.keys(selected)[0] : undefined;
    const hit = this._built.find((entry) =>
      entry.handles.some((handle) => handle.id === navaraLayerId),
    );

    const entries =
      hit && hit.id === layerId && properties
        ? [
            {
              feature: { ...properties } as IIdentifiedFeature,
              floaterOpen: this._model.isStoryPresentationActive(),
            },
          ]
        : [];

    this._model.syncIdentifiedFeatures(
      entries,
      this._mainViewId ?? this._model.getClientId().toString(),
    );
  }

  async addSource(): Promise<void> {
    await this._scheduleSync();
  }

  removeSource(id: string): void {
    this._sourceDefs.delete(id);
    this._geojsonData.delete(id);
    void this._scheduleSync();
  }

  async updateSource(id: string, source: IJGISSource): Promise<void> {
    this._sourceDefs.set(id, source);
    this._geojsonData.delete(id);
    await this._scheduleSync();
  }

  async addLayer(id: string, layer: IJGISLayer, index?: number): Promise<void> {
    this._callbacks?.onLayerAddStarted?.();
    this._added.add(id);
    this._layerDefs.set(id, layer);
    if (!this._unsupportedReason(layer)) {
      this._layerOrder = this._layerOrder.filter((layerId) => layerId !== id);
      this._layerOrder.splice(index ?? this._layerOrder.length, 0, id);
      await this._scheduleSync();
    }
    this._reportAdded(id, layer);
    this._callbacks?.onAllLayersSettled?.();
  }

  removeLayer(id: string): void {
    this._added.delete(id);
    this._layerDefs.delete(id);
    this._layerOrder = this._layerOrder.filter((layerId) => layerId !== id);
    void this._scheduleSync();
  }

  async updateLayer(id: string, layer: IJGISLayer): Promise<void> {
    this._layerDefs.set(id, layer);
    await this._scheduleSync();
  }

  /**
   * The layer as last handed to us. Story overrides pass a modified copy
   * that never reaches the shared model, so it wins over the model.
   */
  private _layer(id: string): IJGISLayer | undefined {
    return this._layerDefs.get(id) ?? this._model.getLayer(id);
  }

  private _source(id: string): IJGISSource | undefined {
    return this._sourceDefs.get(id) ?? this._model.getSource(id);
  }

  /** One rebuild for the whole list, then the per-layer callbacks. */
  async updateLayers(layerIds: string[]): Promise<void> {
    const ids = layerIds.filter((id) => this._layer(id));
    const added = ids.filter((id) => !this._added.has(id));
    added.forEach((id) => {
      this._added.add(id);
      this._callbacks?.onLayerAddStarted?.();
    });

    this._added = new Set(ids);
    this._layerOrder = ids.filter(
      (id) => !this._unsupportedReason(this._layer(id)!),
    );
    await this._scheduleSync();

    added.forEach((id) => this._reportAdded(id, this._layer(id)!));
    this._callbacks?.onAllLayersSettled?.();

    if (this._pendingZoomLayerId) {
      const pending = this._pendingZoomLayerId;
      this._pendingZoomLayerId = null;
      this.onZoomToPosition(pending);
    }
  }

  private _unsupportedReason(layer: IJGISLayer): string | undefined {
    const sourceId = layer.parameters?.source;
    const source = sourceId ? this._source(sourceId) : undefined;
    return getUnsupportedReason(this.supportedFeatures, layer, source);
  }

  private _reportAdded(id: string, layer: IJGISLayer): void {
    const unsupported = this._unsupportedReason(layer);
    if (unsupported) {
      this._log(
        'warning',
        `NavaraAdapter: skipping layer ${id}. ${unsupported}`,
      );
      this._callbacks?.onLayerError?.(id, unsupported);
    } else if (!this._failedLayers.has(id)) {
      this._callbacks?.onLayerLoaded?.(id);
    }
    this._callbacks?.onLayerInserted?.(this._added.size);
    this._callbacks?.onLayerAddSettled?.(id);
  }

  private _scheduleSync(): Promise<void> {
    this._syncQueue = this._syncQueue
      .then(() => this._sync())
      .catch((error) =>
        this._log('error', `NavaraAdapter: ${(error as Error)?.message}`),
      );
    return this._syncQueue;
  }

  /**
   * Make Navara's layer stack match the document: keep the unchanged bottom
   * of the stack, delete everything above it, and add the rest in order.
   */
  private async _sync(): Promise<void> {
    if (!this._view) {
      return;
    }

    const desired = this._desiredEntries();

    let keep = 0;
    while (
      keep < this._built.length &&
      keep < desired.length &&
      this._built[keep].id === desired[keep].id &&
      JSONExt.deepEqual(this._built[keep].snapshot, desired[keep].snapshot)
    ) {
      keep++;
    }

    for (const entry of this._built.splice(keep).reverse()) {
      entry.handles.forEach((handle) => handle.delete());
    }

    this._built.forEach((entry, i) => {
      const { style } = desired[i];
      if (!JSONExt.deepEqual({ ...entry.style }, { ...style })) {
        entry.setStyle?.(style);
        entry.style = style;
      }
    });

    // Fetch the sources in parallel; layers still go in one at a time, in order.
    const sourceIds = new Set(
      desired
        .slice(keep)
        .map((entry) => this._layer(entry.id)?.parameters?.source)
        .filter((id): id is string => !!id),
    );
    await Promise.allSettled(
      [...sourceIds].map((id) => this._ensureSource(id)),
    );

    for (const entry of desired.slice(keep)) {
      this._failedLayers.delete(entry.id);
      let built: Pick<IBuiltEntry, 'handles' | 'setStyle'> = { handles: [] };
      try {
        built = await this._buildEntry(entry.id, entry.style);
      } catch (error) {
        const message = `Could not draw layer: ${(error as Error)?.message}`;
        this._failedLayers.add(entry.id);
        this._log('error', `NavaraAdapter: ${message}`);
        this._callbacks?.onLayerError?.(entry.id, message);
      }
      this._built.push({ ...entry, ...built });
    }

    this._releaseUnusedSources(desired);
  }

  private _desiredEntries(): IDesiredEntry[] {
    const layers = Object.fromEntries(
      this._layerOrder.map((id) => [id, this._layer(id)!]),
    );
    const ids = this._layerOrder.filter(
      (id) =>
        layers[id] &&
        layers[id].type !== 'StorySegmentLayer' &&
        (STYLABLE_LAYERS.has(layers[id].type) || (layers[id].visible ?? true)),
    );

    const isTerrain = (id: string) => layers[id].type === 'TerrainLayer';
    const terrain = ids.filter(isTerrain).slice(-1);
    const others = ids.filter((id) => !isTerrain(id));

    const entry = (id: string): IDesiredEntry => {
      const layer = layers[id];
      const sourceId = layer.parameters?.source;
      const source = sourceId ? this._source(sourceId) : null;
      const style = {
        visible: layer.visible ?? true,
        opacity: layer.parameters?.opacity ?? 1,
      };
      if (!STYLABLE_LAYERS.has(layer.type)) {
        return { id, snapshot: [layer, source] as any, style };
      }
      const { visible: _visible, ...rest } = layer;
      const { opacity: _opacity, ...parameters } = layer.parameters ?? {};
      return {
        id,
        snapshot: [{ ...rest, parameters }, source] as any,
        style,
      };
    };

    return [
      terrain.length
        ? entry(terrain[0])
        : {
            id: ELLIPSOID_ID,
            snapshot: null,
            style: { visible: true, opacity: 1 },
          },
      ...others.map(entry),
    ];
  }

  private async _buildEntry(
    id: string,
    style: ILayerStyle,
  ): Promise<Pick<IBuiltEntry, 'handles' | 'setStyle'>> {
    if (id === ELLIPSOID_ID) {
      this._terrainSource = undefined;
      return {
        handles: [this._view.addLayer({ type: 'terrain', ellipsoid: {} })],
      };
    }

    const layer = this._layer(id);
    const sourceId = layer?.parameters?.source;
    if (!layer || !sourceId) {
      return { handles: [] };
    }
    const source = await this._ensureSource(sourceId);
    const add = (description: Record<string, unknown>) =>
      this._view.addLayer({
        ...description,
        source,
      } as unknown as LayerDescription);

    switch (layer.type) {
      case 'RasterLayer': {
        const raster = (s: ILayerStyle) => ({
          raster: { opacity: s.opacity, show: s.visible },
        });
        const handle = add({ type: 'raster', ...raster(style) });
        return {
          handles: [handle],
          setStyle: (s) => handle.update(raster(s) as LayerDescription),
        };
      }

      case 'HillshadeLayer': {
        const { opacity = 0.3 } = layer.parameters as IHillshadeLayer;
        return {
          handles: [
            add({
              type: 'raster',
              raster: { show: false },
              hillshade: { exaggeration: opacity },
            }),
          ],
        };
      }

      case 'TerrainLayer': {
        const { exaggeration = 1 } = layer.parameters as ITerrainLayer;
        this._terrainSource = source;
        return {
          handles: [
            add({
              type: 'terrain',
              terrain: { exaggeration, castShadow: true, receiveShadow: true },
            }),
          ],
        };
      }

      case 'VectorLayer':
      case 'VectorTileLayer': {
        const parameters = layer.parameters as IVectorLayer;
        const sourceModel = this._source(sourceId);
        const sourceLayer = (sourceModel?.parameters as IVectorTileSource)
          ?.sourceLayer;

        if (sourceModel?.type === 'MarkerSource') {
          const { color } = sourceModel.parameters as IMarkerSource;
          const billboard = (s: ILayerStyle) => ({
            billboard: { opacity: s.opacity, show: s.visible },
          });
          const handle = add({
            type: 'vector',
            billboard: {
              ...billboard(style).billboard,
              url: markerImageUrl(color || '#3463a0'),
              size: 32,
              sizeInMeters: false,
              anchor: 'bottom',
              declutter: false,
            },
          });
          return {
            handles: [handle],
            setStyle: (s) => handle.update(billboard(s) as LayerDescription),
          };
        }

        const symbology = parameters.symbologyState as IGrammarSymbologyState;
        const filters = grammarFields(symbology);
        const current = { ...style };
        const specs = grammarToNavaraLayers(
          symbology,
          this._geojsonData.get(sourceId),
        );
        const material = (spec: INavaraVectorLayerSpec, s: ILayerStyle) => ({
          [spec.kind]: {
            ...spec.material,
            opacity: spec.alpha * s.opacity,
            // Blending costs a sort per frame; only pay it when needed.
            transparent: !!spec.evaluate || spec.alpha * s.opacity < 1,
            show: s.visible,
          },
        });

        const handles = specs.map((spec) => {
          const handle = add({
            type: 'vector',
            ...material(spec, style),
            ...(sourceLayer ? { sourceLayers: [sourceLayer] } : {}),
          });
          const evaluate = spec.evaluate;
          if (evaluate) {
            handle.on('featureUpdated', ({ evaluator }) => {
              evaluator.evaluate(
                ({ properties }) => evaluate(properties ?? {}, current.opacity),
                filters ? { filters } : undefined,
              );
            });
          }
          return handle;
        });

        return {
          handles,
          // Layer.update() re-emits featureUpdated, so evaluators rerun.
          setStyle: (s) => {
            Object.assign(current, s);
            specs.forEach((spec, i) =>
              handles[i].update(material(spec, s) as LayerDescription),
            );
          },
        };
      }

      default:
        throw new Error(`${layer.type} is not supported by Navara.`);
    }
  }

  private async _ensureSource(sourceId: string): Promise<Source> {
    const model = this._source(sourceId);
    if (!model) {
      throw new Error(`Source "${sourceId}" not found.`);
    }

    const snapshot = model as unknown as ReadonlyJSONValue;
    const existing = this._sources.get(sourceId);
    if (existing && JSONExt.deepEqual(existing.snapshot, snapshot)) {
      return existing.source;
    }
    if (existing) {
      existing.source.delete();
    }

    const source = this._view.addSource(
      await this._sourceDescription(sourceId, model),
    );
    this._sources.set(sourceId, { source, snapshot });
    return source;
  }

  private _releaseUnusedSources(kept: IDesiredEntry[]) {
    const used = new Set(
      kept.map((entry) => this._layer(entry.id)?.parameters?.source),
    );
    for (const [sourceId, { source }] of this._sources) {
      if (!used.has(sourceId) && source.delete()) {
        this._sources.delete(sourceId);
      }
    }
  }

  private async _sourceDescription(
    id: string,
    source: IJGISSource,
  ): Promise<SourceDescription> {
    switch (source.type) {
      case 'RasterSource': {
        const parameters = source.parameters as IRasterSource;
        return {
          type: 'raster-tile',
          ...this._tileUrl(source),
          minZoom: parameters.minZoom,
          maxZoom: parameters.maxZoom,
        };
      }

      case 'RasterDemSource': {
        const { url } = this._tileUrl(source);
        if (url.endsWith('.terrain')) {
          return {
            type: 'quantized-mesh',
            url,
            requestVertexNormals: true,
            requestWaterMask: true,
          };
        }
        return {
          type: 'raster-dem',
          ...this._tileUrl(source),
          elevationDecoder: TERRARIUM_ELEVATION_DECODER(),
        };
      }

      case 'VectorTileSource': {
        const parameters = source.parameters as IVectorTileSource;
        return {
          type: 'vector-tile',
          ...this._tileUrl(source),
          minZoom: parameters.minZoom,
          maxZoom: parameters.maxZoom,
        };
      }

      case 'GeoJSONSource': {
        let data = source.parameters?.data;
        if (!data) {
          data = await loadFile({
            filepath: source.parameters?.path,
            type: 'GeoJSONSource',
            model: this._model,
          });
        }
        if (typeof data === 'string') {
          data = JSON.parse(data);
        }
        this._geojsonData.set(id, data);
        const count =
          data?.type === 'FeatureCollection' ? data.features.length : 1;
        return {
          type: 'geojson',
          data,
          tiled: count > TILED_GEOJSON_FEATURES,
        };
      }

      case 'MarkerSource': {
        const { feature } = source.parameters as IMarkerSource;
        const data: GeoJSONFeature = {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: feature.coords },
          properties: feature.properties ?? {},
        };
        this._geojsonData.set(id, data);
        return { type: 'geojson', data };
      }

      default:
        throw new Error(`${source.type} is not supported by Navara.`);
    }
  }

  /** Navara reads `{z}/{x}/{y}` templates; `{-y}` means a TMS tile scheme. */
  private _tileUrl(source: IJGISSource): { url: string; tms?: boolean } {
    const parameters = source.parameters as IRasterSource;
    let url = parameters.url;
    for (const [name, value] of Object.entries(
      parameters.urlParameters ?? {},
    )) {
      url = url.replace(`{${name}}`, value);
    }
    url = url
      .replace('{max_zoom}', String(parameters.maxZoom))
      .replace('{min_zoom}', String(parameters.minZoom));

    return url.includes('{-y}')
      ? { url: url.replace('{-y}', '{y}'), tms: true }
      : { url };
  }

  /** Camera-to-target distance that shows `zoom` in MapLibre's 512px tiles. */
  private _distanceForZoom(zoom: number, lat: number): number {
    return this._view.zoomLevelToCameraDistance(zoom, lat, TILE_SIZE) ?? 0;
  }

  private _zoomForDistance(distance: number, lat: number): number {
    return Math.log2(this._distanceForZoom(0, lat) / distance);
  }

  private _metersPerPixel(zoom: number, lat: number): number {
    return (EARTH_CIRCUMFERENCE * this._cosLat(lat)) / (TILE_SIZE * 2 ** zoom);
  }

  /** Approximate [west, south, east, north] seen from straight above. */
  private _extentAround(
    lng: number,
    lat: number,
    zoom: number,
  ): [number, number, number, number] {
    const metersPerPixel = this._metersPerPixel(zoom, lat);
    const degreesPerMeter = 360 / EARTH_CIRCUMFERENCE;
    const halfLng =
      ((this._target.clientWidth / 2) * metersPerPixel * degreesPerMeter) /
      this._cosLat(lat);
    const halfLat =
      (this._target.clientHeight / 2) * metersPerPixel * degreesPerMeter;
    return [lng - halfLng, lat - halfLat, lng + halfLng, lat + halfLat];
  }

  private _cosLat(lat: number): number {
    return Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
  }

  private _scaleForZoom(zoom: number, lat: number): number {
    const dpi = 25.4 / 0.28;
    const inchesPerMeter = 1000 / 25.4;
    return this._metersPerPixel(zoom, lat) * inchesPerMeter * dpi;
  }

  private _cameraFor(
    lng: number,
    lat: number,
    zoom: number,
    bearing?: number,
    pitch?: number,
    height = 0,
  ) {
    const current =
      bearing === undefined || pitch === undefined
        ? this._view.camera.orientation
        : {};
    return {
      lng,
      lat,
      height,
      distance: this._distanceForZoom(zoom, lat),
      heading: bearing ?? current.heading ?? 0,
      pitch: pitch === undefined ? (current.pitch ?? -90) : pitch - 90,
      roll: 0,
    };
  }

  private async _setCamera(
    lng: number,
    lat: number,
    zoom: number,
    bearing?: number,
    pitch?: number,
  ): Promise<void> {
    const flight = ++this._flight;
    const height = await this._groundHeight(lng, lat, zoom);
    if (flight !== this._flight) {
      return;
    }
    this._view.setCamera(
      this._cameraFor(lng, lat, zoom, bearing, pitch, height),
    );
  }

  /**
   * Terrain height under a point, so the camera aims at the ground instead of
   * at sea level inside a mountain.
   */
  private async _groundHeight(
    lng: number,
    lat: number,
    zoom: number,
  ): Promise<number> {
    if (!this._terrainSource) {
      return 0;
    }
    try {
      const [sample] = await this._view.sampleTerrainMostDetailed(
        this._terrainSource,
        [{ lat, lng }],
        // A fixed, coarse level is enough to aim the camera, and does not
        // probe for tiles above the source's real maximum zoom.
        { level: Math.max(0, Math.min(Math.floor(zoom), 12)) },
      );
      return sample?.height ?? 0;
    } catch (error) {
      this._log(
        'warning',
        `NavaraAdapter: could not read terrain height: ${
          (error as Error)?.message
        }`,
      );
      return 0;
    }
  }

  /**
   * The view as MapLibre would describe it: the point under the middle of the
   * canvas, a zoom for the distance to it, and bearing/pitch in its degrees.
   */
  private _readView(): {
    lng: number;
    lat: number;
    zoom: number;
    bearing: number;
    pitch: number;
  } {
    const camera = this._view.camera;
    const { heading = 0, pitch = -90 } = camera.orientation;
    camera.raw.updateMatrixWorld();
    const eye = camera.raw.getWorldPosition(new Vector3());
    const forward = camera.raw.getWorldDirection(new Vector3());
    let distance = rayToEllipsoid(eye, forward);
    if (distance !== undefined && this._terrainSource) {
      const ground = vector3ToGeodetic(
        eye.clone().addScaledVector(forward, distance),
      );
      const height = this._view.sampleTerrainHeight(ground);
      if (height) {
        distance = rayToEllipsoid(eye, forward, height) ?? distance;
      }
    }

    const { lng, lat } =
      distance === undefined
        ? camera.positionGeographic
        : vector3ToGeodetic(eye.addScaledVector(forward, distance));
    return {
      lng,
      lat,
      zoom: this._zoomForDistance(
        distance ?? camera.positionGeographic.height,
        lat,
      ),
      bearing: heading,
      pitch: pitch + 90,
    };
  }

  /**
   * Keeps the sun high wherever the user looks. It only follows big moves,
   * so the light does not shift after every pan.
   */
  private _setNoonAt(lng: number): void {
    if (
      this._sunLng !== undefined &&
      Math.abs(((lng - this._sunLng + 540) % 360) - 180) < SUN_FOLLOW_DEGREES
    ) {
      return;
    }
    this._sunLng = lng;
    const today = new Date();
    const noonUtc = Date.UTC(
      today.getUTCFullYear(),
      today.getUTCMonth(),
      today.getUTCDate(),
      12,
    );
    this._view.atmosphere.date = new Date(noonUtc - (lng / 15) * 3600 * 1000);
  }

  private _geodeticFromEcef(
    point: { x: number; y: number; z: number } | undefined,
  ): number[] | null {
    if (!point || !Number.isFinite(point.x)) {
      return null;
    }
    const { lng, lat } = vector3ToGeodetic(
      new Vector3(point.x, point.y, point.z),
    );
    return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null;
  }

  /** Screen pixel of a lng/lat on the ellipsoid, or undefined when behind. */
  private _project(lng: number, lat: number): [number, number] | undefined {
    const camera = this._view.camera.raw;
    const ndc = geodeticToVector3({ lng, lat, height: 0 }).project(camera);
    if (ndc.z > 1) {
      return undefined;
    }
    const { clientWidth, clientHeight } = this._view.canvas;
    return [((ndc.x + 1) / 2) * clientWidth, ((1 - ndc.y) / 2) * clientHeight];
  }

  getZoom(): number {
    return this._readView().zoom;
  }

  getViewportId(): string {
    return this._target.id;
  }

  getProjection(): IMapProjection {
    return { code: 'EPSG:3857', units: 'm' };
  }

  setProjection(): IMapProjection | undefined {
    return undefined;
  }

  getPixelFromCoordinate(coordinate: number[]): [number, number] {
    return this._project(coordinate[0], coordinate[1]) ?? [NaN, NaN];
  }

  toLonLat(coordinate: number[]): number[] {
    return coordinate;
  }

  flyToPosition(
    center: JgisCoordinates,
    zoom: number,
    duration = 1000,
    transitionType?: 'linear' | 'immediate' | 'smooth',
    pitch?: number,
    bearing?: number,
  ): void {
    const flight = ++this._flight;
    void this._groundHeight(center.x, center.y, zoom).then((height) => {
      if (flight !== this._flight) {
        return;
      }
      const camera = this._cameraFor(
        center.x,
        center.y,
        zoom,
        bearing,
        pitch,
        height,
      );
      if (transitionType === 'immediate') {
        this._view.setCamera(camera);
        return;
      }
      void this._view.flyTo(camera, {
        duration,
        ...(transitionType === 'linear' ? { easing: 'linear' as const } : {}),
      });
    });
  }

  moveToPosition(
    center: JgisCoordinates,
    zoom: number,
    duration = 1000,
    easing?: 'ease' | 'linear',
  ): void {
    const flight = ++this._flight;
    void this._groundHeight(center.x, center.y, zoom).then((height) => {
      if (flight !== this._flight) {
        return;
      }
      const camera = this._cameraFor(
        center.x,
        center.y,
        zoom,
        undefined,
        undefined,
        height,
      );
      void this._view.flyTo(
        camera,
        this._straightFlight(
          camera,
          duration,
          easing === 'linear' ? 'linear' : 'cubicInOut',
        ),
      );
    });
  }

  /**
   * Flight options without the climb `flyTo` adds by default, which makes
   * short repeated moves (following a user) bob up and down.
   */
  private _straightFlight(
    camera: ReturnType<NavaraAdapter['_cameraFor']>,
    duration: number,
    easing: 'linear' | 'cubicInOut',
  ) {
    const targetHeight =
      camera.height +
      camera.distance * Math.sin((-camera.pitch * Math.PI) / 180);
    return {
      duration,
      easing,
      maxHeight: Math.max(
        this._view.camera.positionGeographic.height,
        targetHeight,
      ),
    };
  }

  applyOptions(options: IJGISOptions): undefined {
    const { latitude = 0, longitude = 0, zoom = 0, bearing, pitch } = options;
    void this._setCamera(longitude, latitude, zoom, bearing ?? 0, pitch ?? 0);
    return undefined;
  }

  updateClientPointerPositions(
    clientPointers: Record<number, ClientPointer>,
  ): Record<number, ClientPointer> {
    const updated = { ...clientPointers };
    for (const [clientId, pointer] of Object.entries(updated)) {
      const pixel = this._project(
        pointer.lonLat.longitude,
        pointer.lonLat.latitude,
      );
      if (pixel) {
        updated[Number(clientId)] = {
          ...pointer,
          coordinates: { x: pixel[0], y: pixel[1] },
        };
      }
    }
    return updated;
  }

  setZoomButtonsEnabled(): void {
    this._notImplemented('setZoomButtonsEnabled');
  }

  setNavigationEnabled(enabled: boolean): void {
    const enable = enabled && !this._inPresentationMode;
    this._view.camera.options = {
      enableSpin: enable,
      enableTilt: enable,
      enableZoom: enable,
    };
  }

  enterPresentationMode(): void {
    this._inPresentationMode = true;
    this.setNavigationEnabled(false);
  }

  exitPresentationMode(): void {
    this._inPresentationMode = false;
    this.setNavigationEnabled(true);
  }

  registerMap(path?: string): void {
    if (window.jupytergisMaps === undefined) {
      return;
    }
    const base = path || 'unsaved';
    let key = base;
    for (let n = 2; window.jupytergisMaps[key] !== undefined; n++) {
      key = `${base}#${n}`;
    }
    (window.jupytergisMaps as Record<string, unknown>)[key] = this._view;
    this._mapKey = key;
    this._target.setAttribute('data-jgis-map', key);
  }

  unregisterMap(): void {
    if (window.jupytergisMaps === undefined || this._mapKey === undefined) {
      return;
    }
    delete window.jupytergisMaps[this._mapKey];
    this._target.removeAttribute('data-jgis-map');
    this._mapKey = undefined;
  }

  onZoomToPosition(id: string): void {
    const annotation = this._model.annotationModel?.getAnnotation(id);
    if (annotation) {
      this.flyToPosition(annotation.position, annotation.zoom);
      return;
    }

    const layer = this._model.getLayer(id);
    if (layer?.type === 'StorySegmentLayer') {
      const { latitude, longitude, zoom, transition, pitch, bearing } =
        layer.parameters as IStorySegmentLayer;
      this.flyToPosition(
        { x: longitude, y: latitude },
        zoom,
        (transition.time ?? 1) * 1000,
        transition.type,
        pitch,
        bearing,
      );
      return;
    }

    if (!this._built.some((entry) => entry.id === id)) {
      this._pendingZoomLayerId = id;
      return;
    }

    const sourceId = layer?.parameters?.source;
    const data = sourceId ? this._geojsonData.get(sourceId) : undefined;
    const extent = data ? geoJsonExtent(data) : undefined;
    if (!extent) {
      this._log('warning', `Layer ${id} extent is not known.`);
      return;
    }
    this._fitExtent(extent);
  }

  private _fitExtent([minX, minY, maxX, maxY]: number[]): void {
    const lng = (minX + maxX) / 2;
    const lat = (minY + maxY) / 2;
    const metersX =
      ((maxX - minX) / 360) * EARTH_CIRCUMFERENCE * this._cosLat(lat);
    const metersY = ((maxY - minY) / 360) * EARTH_CIRCUMFERENCE;
    const metersPerPixel =
      1.2 *
      Math.max(
        metersX / (this._target.clientWidth || TILE_SIZE),
        metersY / (this._target.clientHeight || TILE_SIZE),
        1e-3,
      );
    const zoom = Math.min(
      16,
      Math.log2(
        (EARTH_CIRCUMFERENCE * this._cosLat(lat)) /
          (TILE_SIZE * metersPerPixel),
      ),
    );
    this.flyToPosition({ x: lng, y: lat }, zoom, 1000, 'smooth');
  }

  convertFeatureToMs(): void {
    this._notImplemented('convertFeatureToMs');
  }

  setLayerComparison(): void {
    this._notImplemented('setLayerComparison');
  }

  handleLocationIndicatorToggled(): void {
    this._notImplemented('handleLocationIndicatorToggled');
  }

  flyToGeometry(geometry: Geometry): void {
    const extent = geoJsonExtent({ type: 'Feature', geometry, properties: {} });
    if (extent) {
      this._fitExtent(extent);
    }
  }

  highlightFeatureOnMap(): void {
    this._notImplemented('highlightFeatureOnMap');
  }

  handleGeolocationChanged(): void {
    this._notImplemented('handleGeolocationChanged');
  }

  startLocationIndicator(): void {
    this._notImplemented('startLocationIndicator');
  }

  stopLocationIndicator(): void {
    this._notImplemented('stopLocationIndicator');
  }

  computeFeatureFloaterPosition(): { x: number; y: number } | undefined {
    return undefined;
  }

  handleDrawModeChanged(): void {
    this._notImplemented('handleDrawModeChanged');
  }

  clearHighlightIfNotIdentifying(): void {
    // No highlight to clear yet.
  }

  get drawTool(): IDrawToolAdapter {
    return NOOP_DRAW_TOOL;
  }

  onFeatureStoresChanged = (): void => {
    this._notImplemented('onFeatureStoresChanged');
  };

  get supportedFeatures() {
    return NAVARA_FEATURES;
  }

  private _notImplemented(name: string): void {
    if (this._warnedOnce.has(name)) {
      return;
    }
    this._warnedOnce.add(name);
    this._log('warning', `NavaraAdapter.${name} is not implemented yet.`);
  }

  private _log(
    level: 'debug' | 'info' | 'warning' | 'error' | 'critical',
    message: string,
  ): void {
    if (level === 'error' || level === 'critical') {
      // eslint-disable-next-line no-console
      console.error(message);
    } else if (level === 'warning') {
      // eslint-disable-next-line no-console
      console.warn(message);
    }

    this._loggerRegistry
      ?.getLogger(this._model.filePath)
      .log({ type: 'text', level, data: message });
  }

  private _model: IJupyterGISModel;
  private _view: ThreeView<DefaultDescriptions>;
  private _target: HTMLElement;
  private _container?: HTMLDivElement;
  private _resizeObserver?: ResizeObserver;
  private _callbacks?: IMapAdapterCallbacks;
  private _mainViewId?: string;
  private _loggerRegistry?: IMapAdapterOptions['loggerRegistry'];
  private _mapKey?: string;
  private _lastPointerCoord: number[] | null = null;
  private _inPresentationMode = false;
  private _sunLng?: number;
  private _terrainSource?: Source;
  /** Latest camera move; an older one still waiting on the terrain is dropped. */
  private _flight = 0;
  private _pendingZoomLayerId: string | null = null;
  private _layerOrder: string[] = [];
  private _built: IBuiltEntry[] = [];
  private _failedLayers = new Set<string>();
  /** Every layer MainView handed us, drawn or not; MainView counts them. */
  private _added = new Set<string>();
  private _layerDefs = new Map<string, IJGISLayer>();
  private _sourceDefs = new Map<string, IJGISSource>();
  private _sources = new Map<
    string,
    { source: Source; snapshot: ReadonlyJSONValue }
  >();
  private _geojsonData = new Map<string, GeoJSONFeature | FeatureCollection>();
  private _syncQueue: Promise<void> = Promise.resolve();
  private _warnedOnce = new Set<string>();
}

/** The marker icon MapLibre uses, as an image URL. */
function markerImageUrl(color: string): string {
  const svg = markerIcon.svgstr
    .split('{{COLOR}}')
    .join(color)
    .replace('<svg', '<svg width="128" height="128"');
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/**
 * Distance along a unit ray from an ECEF point to the WGS84 ellipsoid raised
 * by `height`, or undefined when the ray misses it. Same target
 * `setCamera({ distance, height })` uses.
 */
function rayToEllipsoid(
  origin: Vector3,
  direction: Vector3,
  height = 0,
): number | undefined {
  const a = 6378137 + height;
  const k = a / (6356752.314245 + height);
  const o = new Vector3(origin.x, origin.y, origin.z * k);
  const d = new Vector3(direction.x, direction.y, direction.z * k);
  const qa = d.dot(d);
  const qb = 2 * o.dot(d);
  const qc = o.dot(o) - a * a;
  const disc = qb * qb - 4 * qa * qc;
  if (disc < 0) {
    return undefined;
  }
  const t = (-qb - Math.sqrt(disc)) / (2 * qa);
  return t > 0 ? t : undefined;
}

function geoJsonExtent(
  data: GeoJSONFeature | FeatureCollection,
): number[] | undefined {
  const extent = [Infinity, Infinity, -Infinity, -Infinity];

  const visit = (coords: any): void => {
    if (typeof coords[0] === 'number') {
      extent[0] = Math.min(extent[0], coords[0]);
      extent[1] = Math.min(extent[1], coords[1]);
      extent[2] = Math.max(extent[2], coords[0]);
      extent[3] = Math.max(extent[3], coords[1]);
      return;
    }
    coords.forEach(visit);
  };

  const visitGeometry = (geometry: Geometry | null | undefined): void => {
    if (!geometry) {
      return;
    }
    if (geometry.type === 'GeometryCollection') {
      geometry.geometries.forEach(visitGeometry);
      return;
    }
    visit(geometry.coordinates);
  };

  const features = data.type === 'FeatureCollection' ? data.features : [data];
  features.forEach((feature) => visitGeometry(feature.geometry));
  return Number.isFinite(extent[0]) ? extent : undefined;
}
