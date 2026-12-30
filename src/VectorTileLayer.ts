import { computed, defineComponent, h, onBeforeUnmount, shallowRef, watch, watchEffect, type PropType } from 'vue';
import {
    TileServerRegistry,
    createRasterLayerState,
    TileScheme,
    RasterTilePreferenceKey,
    VectorStyleSupportKey,
    type AttributionRule,
    type GeoPoint,
    type RasterLayerState,
} from '@mapconductor/js-sdk-core';
import { RasterLayer, mapContextInternal, useMapContext, useMapServiceRegistry, type SdkComponent } from '@mapconductor/js-sdk-vue';
import {
    HANDOVER_MS,
    PMTILES_RELEASE_MS,
    PMTilesSources,
    VectorTileProvider,
    devicePixelRatioClamped,
    geoPackageFeatureAt,
    serveGeoPackages,
    servePMTiles,
    styleAttributions,
    styleText,
    type VectorTileFeature,
} from '@mapconductor/js-vectortile';
import { NO_STYLE_RULES, type StyleRules } from '@mapconductor/js-vectorstyle';

export interface VectorTileLayerProps {
    /**
     * A `style.json` URL, its raw text, or the parsed object.
     *
     * A vector source may name a PMTiles archive the way MapLibre does --
     * `"url": "pmtiles://https://…/file.pmtiles"`, or
     * `"tiles": ["pmtiles://<archive>/{z}/{x}/{y}"]` -- on every map. The
     * archive is read a range at a time, so the server has to support HTTP
     * `Range`; its zoom range and bounds come from its header unless the
     * style sets them.
     */
    style: string | object;
    /**
     * Adjustments applied to the style before anything is drawn -- the same
     * rules `VectorStyle` takes, so "roads are white" or "no buildings"
     * reads the same wherever it is written.
     *
     * A rule that hides a role is the reason to reach for this rather than
     * editing the document: the layers are switched off in the document the
     * renderer is given, so nothing about them is drawn.
     *
     * Left out, the style is drawn as its author wrote it and the compiler's
     * wasm is never fetched.
     */
    rules?: StyleRules;
    /**
     * Output tile size in pixels. Left out, the backend decides: a provider
     * that has registered a `RasterTilePreference` is answered, and anything
     * else gets 512.
     */
    tileSize?: number;
    opacity?: number;
    visible?: boolean;
    maxZoom?: number;
    /**
     * Headers sent with every source tile request — auth tokens, API keys.
     * A PMTiles archive is read with them too.
     */
    headers?: Record<string, string>;
    /**
     * Reasons the style may not render as intended: undrawn layer types,
     * sources that cannot be fetched, Mapbox `imports`. Worth surfacing — the
     * failure mode that matters is a blank tile.
     */
    onDiagnostics?: (messages: string[]) => void;
    /**
     * Where the ground sits among the map's raster layers; a higher value is
     * drawn above a lower one. The labels are drawn 1000 above it. As
     * react-vectortile's; not used with `asBasemap` on a map that draws the
     * style itself.
     */
    zIndex?: number;
    /**
     * Told of the feature a map click hits in a `geopackage://` source, and
     * where (react-vectortile's `onClick`). Map clicks are not taken: the
     * map's own `onMapClick` still runs, first.
     */
    onClick?: (feature: VectorTileFeature, position: GeoPoint) => void;
    /**
     * The style is the basemap, not a layer over one.
     *
     * On a map that renders vector styles itself (MapLibre, Mapbox, MapTiler
     * -- anything registering `VectorStyleSupportKey`) this hands the style
     * over directly and mounts no raster layer at all. Elsewhere it changes
     * nothing here; the app blanks the map's own basemap (a `None` design)
     * and the opaque raster tiles are the map.
     */
    asBasemap?: boolean;
}

const clamp = (value: number): number => Math.min(1, Math.max(0, value));
/** How far above the ground the labels are drawn (react-vectortile's LABEL_Z_OFFSET). */
const LABEL_Z_OFFSET = 1000;

/**
 * Draws a MapLibre vector style on any map backend, by rendering it to raster
 * tiles in the browser and serving them through the SDK's local tile server.
 *
 * The Vue form of react-vectortile's `VectorTileLayer`: same props, same
 * steps in the same order (each React effect is a `watch` here). See that
 * component for the reasoning behind each step.
 *
 * ```vue
 * <VectorTileLayer style="https://example.com/style.json" :opacity="0.9" />
 * ```
 */
export const VectorTileLayer = defineComponent({
    name: 'VectorTileLayer',
    inheritAttrs: false,
    props: {
        style: { type: [String, Object] as PropType<string | object>, required: true },
        rules: Object as PropType<StyleRules>,
        tileSize: Number,
        opacity: { type: Number, default: 1 },
        visible: { type: Boolean, default: undefined },
        maxZoom: { type: Number, default: 22 },
        headers: Object as PropType<Record<string, string>>,
        onDiagnostics: Function as PropType<(messages: string[]) => void>,
        zIndex: { type: Number, default: 0 },
        onClick: Function as PropType<(feature: VectorTileFeature, position: GeoPoint) => void>,
        asBasemap: { type: Boolean, default: undefined },
    },
    setup(props) {
        const report = (messages: string[]) => props.onDiagnostics?.(messages);
        const routeId = `vectortile-${Math.random().toString(36).slice(2, 10)}`;
        // Two routes from one provider. The user sees one map; the halves are
        // served, fetched and cached independently.
        const groundRoute = `${routeId}-ground`;
        const labelRoute = `${routeId}-labels`;

        // React reads the registry on every render, because a provider
        // registers as it initialises and the ready re-render is when it first
        // shows up. The registry is not reactive, so here the reads are
        // recomputed when the map's ready flag changes.
        const registry = useMapServiceRegistry();
        const mapContext = useMapContext();
        const readRegistry = <T>(read: () => T): T => {
            void mapContext?.isReady;
            return read();
        };
        const preference = computed(() => readRegistry(() => registry.get(RasterTilePreferenceKey)));
        /** CSS px one tile covers on screen; what the style is read at. */
        const tileSize = computed(() => props.tileSize ?? preference.value?.preferredTileSize ?? 512);
        /** Pixels drawn per tile. */
        const pixelTileSize = computed(() => Math.round(tileSize.value * devicePixelRatioClamped()));
        /** What the map is told: device px or CSS px, as the provider says. */
        const declaredTileSize = computed(() =>
            preference.value?.layoutInDevicePixels ? pixelTileSize.value : tileSize.value,
        );

        // The direct path: the map draws the style itself and nothing below mounts.
        const direct = computed(() =>
            props.asBasemap ? readRegistry(() => registry.get(VectorStyleSupportKey)) ?? undefined : undefined,
        );

        const tileServer = TileServerRegistry.get();
        let provider: VectorTileProvider | null = null;
        /** The routes serving the `geopackage://` sources of the style drawn now (raster path). */
        let geoPackageReleases: (() => void)[] = [];
        const ready = shallowRef(false);

        /** The credits the style's sources ask for, carried by the layers themselves. */
        const credits = shallowRef<AttributionRule[]>([]);

        // Restyling keys off content, not object identity.
        const styleKey = computed(() => (typeof props.style === 'string' ? props.style : JSON.stringify(props.style)));
        const rulesJson = computed(() => props.rules?.json ?? NO_STYLE_RULES.json);
        /** What identifies the document actually drawn. */
        const drawnKey = computed(() => `${styleKey.value}\u0000${rulesJson.value}`);

        /** The document as it will be drawn: the author's style with `rules` applied to it. */
        const drawnStyle = async (onReport?: (messages: string[]) => void): Promise<string | object> => {
            const document = props.style;
            const json = rulesJson.value;
            if (json === NO_STYLE_RULES.json) return document;
            const { compileStyle } = await import('@mapconductor/js-vectorstyle');
            const compiled = await compileStyle(await styleText(document), json);
            if (compiled.diagnostics.length > 0) onReport?.([...compiled.diagnostics]);
            return compiled.style as object;
        };

        // Bumped on every restyle and threaded into the tile URL.
        const styleVersion = shallowRef(0);
        // Bumped when glyphs land.
        const glyphGeneration = shallowRef(0);

        // Normally one each, briefly two while a replacement takes over.
        const grounds = shallowRef<RasterLayerState[]>([]);
        const labels = shallowRef<RasterLayerState[]>([]);

        const visible = () => props.visible ?? true;

        // Strictly increasing, so a replacement always stacks above what it replaces.
        let labelDepth = 0;

        // The service worker has to be controlling the page before any tile
        // request is made, otherwise the first requests 404 before the route exists.
        // `style` is handled by the restyle watch below, not by rebuilding;
        // `headers` and `onDiagnostics` are deliberately not sources.
        watch(
            () => [tileSize.value, pixelTileSize.value, direct.value] as const,
            ([size, pixelSize, directSupport], _old, onCleanup) => {
                if (directSupport) return;
                let cancelled = false;

                (async () => {
                    tileServer.startServiceWorker('/tile-sw.js');
                    await tileServer.waitForController();

                    const releases: (() => void)[] = [];
                    const style = await serveGeoPackages(await drawnStyle(report), props.headers, tileServer, releases, report);
                    if (cancelled) {
                        releases.forEach((done) => done());
                        return;
                    }
                    geoPackageReleases = releases;
                    const created = await VectorTileProvider.create({
                        style,
                        tileSize: pixelSize,
                        displayTileSize: size,
                        cacheBytes: 48 * 1024 * 1024,
                        persistSourceTiles: true,
                        persistRenderedTiles: true,
                        headers: props.headers,
                        onWarning: (message: string) => report([message]),
                    });
                    if (cancelled) {
                        created.dispose();
                        return;
                    }
                    provider = created;

                    created.onGlyphsLoaded = (generation: number) => {
                        glyphGeneration.value = generation;
                    };

                    tileServer.register(groundRoute, created.groundTiles);
                    tileServer.register(labelRoute, created.labelTiles);

                    if (created.diagnostics.length > 0) report(created.diagnostics);
                    credits.value = created.attributions.map((attribution: string) => ({ attribution }));
                    ready.value = true;
                })().catch((error: unknown) => {
                    report([`style could not be loaded: ${String(error)}`]);
                });

                onCleanup(() => {
                    cancelled = true;
                    ready.value = false;
                    grounds.value = [];
                    labels.value = [];
                    tileServer.unregister(groundRoute);
                    tileServer.unregister(labelRoute);
                    provider?.dispose();
                    provider = null;
                    geoPackageReleases.splice(0).forEach((done) => done());
                });
            },
            { immediate: true },
        );

        // Handed over rather than rasterised, keyed on the style's content.
        watch(
            () => [direct.value, drawnKey.value] as const,
            ([directSupport], _old, onCleanup) => {
                if (!directSupport) return;
                let cancelled = false;
                const releases: (() => void)[] = [];
                const release = () => releases.splice(0).forEach((done) => done());
                void drawnStyle(report)
                    .then(async (document) => {
                        // `pmtiles://` and `geopackage://` sources are read here and their
                        // tiles served from the local tile server, the same way on every map.
                        const withGeoPackages = await serveGeoPackages(document, props.headers, tileServer, releases, report);
                        const shown = PMTilesSources.mayName(withGeoPackages)
                            ? await servePMTiles(withGeoPackages, props.headers, tileServer, releases)
                            : withGeoPackages;
                        if (cancelled) {
                            release();
                            return;
                        }
                        directSupport.showStyle(shown, styleAttributions(document));
                        report(['direct: the map draws the style itself']);
                    })
                    .catch((error: unknown) => {
                        report([`style could not be applied: ${String(error)}`]);
                    });
                onCleanup(() => {
                    cancelled = true;
                    directSupport.clearStyle();
                    // After the clear's grace period, so that a remount handing the
                    // same style straight back never finds its tiles gone.
                    setTimeout(release, PMTILES_RELEASE_MS);
                });
            },
            { immediate: true },
        );

        // Restyle in place: a re-rasterise and no network traffic.
        let appliedStyleKey: string | null = null;
        watch(
            () => [drawnKey.value, ready.value] as const,
            ([key, isReady], _old, onCleanup) => {
                const current = provider;
                if (!current || !isReady) return;
                // The boot already applied whatever style was current then.
                if (appliedStyleKey === null) {
                    appliedStyleKey = key;
                    return;
                }
                if (appliedStyleKey === key) return;
                appliedStyleKey = key;

                let cancelled = false;
                const releases: (() => void)[] = [];
                drawnStyle(report)
                    .then((document) => serveGeoPackages(document, props.headers, tileServer, releases, report))
                    .then((document) => current.setStyle(document))
                    .then((diagnostics: string[]) => {
                        // The routes the previous style read from go once its tiles are replaced.
                        const previous = geoPackageReleases;
                        geoPackageReleases = releases;
                        setTimeout(() => previous.forEach((done) => done()), HANDOVER_MS);
                        if (cancelled) return;
                        if (diagnostics.length > 0) report(diagnostics);
                        credits.value = current.attributions.map((attribution: string) => ({ attribution }));
                        styleVersion.value += 1;
                    })
                    .catch((error: unknown) => {
                        report([`style could not be applied: ${String(error)}`]);
                    });
                onCleanup(() => {
                    cancelled = true;
                });
            },
            { immediate: true },
        );

        // The ground: geometry only, keyed by the style alone.
        watch(
            () =>
                [
                    ready.value,
                    styleVersion.value,
                    credits.value,
                    tileSize.value,
                    pixelTileSize.value,
                    declaredTileSize.value,
                    props.maxZoom,
                ] as const,
            ([isReady, version, attributionRules, , , declared, maxZoom], _old, onCleanup) => {
                if (!isReady) return;
                const next = createRasterLayerState({
                    id: `${groundRoute}-s${version}`,
                    source: {
                        type: 'UrlTemplate',
                        template: tileServer.urlTemplate({
                            routeId: groundRoute,
                            tileSize: declared,
                            cacheKey: `s${version}`,
                        }),
                        tileSize: declared,
                        maxZoom,
                        attributionRules,
                        scheme: TileScheme.XYZ,
                    },
                    opacity: clamp(props.opacity),
                    visible: visible(),
                    zIndex: props.zIndex,
                });
                grounds.value = [...grounds.value, next];
                const timer = setTimeout(() => {
                    grounds.value = grounds.value.slice(-1);
                }, HANDOVER_MS);
                onCleanup(() => clearTimeout(timer));
            },
            { immediate: true },
        );

        // The labels: replaced on a restyle and on every glyph arrival, always
        // above the ground and above the generation it takes over from.
        watch(
            () =>
                [
                    ready.value,
                    styleVersion.value,
                    glyphGeneration.value,
                    credits.value,
                    tileSize.value,
                    pixelTileSize.value,
                    declaredTileSize.value,
                    props.maxZoom,
                ] as const,
            ([isReady, version, generation, attributionRules, , , declared, maxZoom], _old, onCleanup) => {
                if (!isReady) return;
                labelDepth += 1;
                const next = createRasterLayerState({
                    id: `${labelRoute}-s${version}-g${generation}`,
                    source: {
                        type: 'UrlTemplate',
                        template: tileServer.urlTemplate({
                            routeId: labelRoute,
                            tileSize: declared,
                            cacheKey: `s${version}-g${generation}`,
                        }),
                        tileSize: declared,
                        maxZoom,
                        // Both halves carry the credit.
                        attributionRules,
                        scheme: TileScheme.XYZ,
                    },
                    opacity: clamp(props.opacity),
                    visible: visible(),
                    zIndex: props.zIndex + LABEL_Z_OFFSET + labelDepth,
                });
                labels.value = [...labels.value, next];
                const timer = setTimeout(() => {
                    labels.value = labels.value.slice(-1);
                }, HANDOVER_MS);
                onCleanup(() => clearTimeout(timer));
            },
            { immediate: true },
        );

        // Pushed onto the existing states rather than rebuilding them: opacity
        // and visibility do not change what a tile contains.
        watchEffect(() => {
            const opacity = clamp(props.opacity);
            const shown = visible();
            for (const state of [...grounds.value, ...labels.value]) {
                state.opacity = opacity;
                state.visible = shown;
            }
            for (const state of grounds.value) state.zIndex = props.zIndex;
            labels.value.forEach((state, i) => {
                state.zIndex = props.zIndex + LABEL_Z_OFFSET + labelDepth - (labels.value.length - 1 - i);
            });
        });

        // Map clicks: the feature of a geopackage:// source under the point, read
        // after the map's own onMapClick (addMapClickObserver does not take them).
        let clickGeneration = 0;
        watch(
            () => [mapContext ? mapContextInternal(mapContext).controller : null, props.onClick !== undefined] as const,
            ([controller, listens], _old, onCleanup) => {
                if (!controller || !listens) return;
                const stop = controller.addMapClickObserver?.((point) => {
                    const zoom = mapContext?.state?.cameraPosition.zoom;
                    if (zoom === undefined) return;
                    // Only the latest click is answered.
                    const mine = ++clickGeneration;
                    void geoPackageFeatureAt(props.style, props.headers, point.longitude, point.latitude, zoom)
                        .then((feature) => {
                            if (feature && mine === clickGeneration) props.onClick?.(feature, point);
                        })
                        .catch((error: unknown) => report([`the clicked feature could not be read: ${String(error)}`]));
                });
                onCleanup(() => {
                    clickGeneration++;
                    stop?.();
                });
            },
            { immediate: true },
        );
        onBeforeUnmount(() => {
            clickGeneration++;
        });

        return () => {
            if (direct.value || grounds.value.length === 0) return null;
            // Ground first: the providers that ignore zIndex stack in mount
            // order, so the labels have to be added after the ground.
            return [
                ...grounds.value.map((state) => h(RasterLayer, { key: state.id, state })),
                ...labels.value.map((state) => h(RasterLayer, { key: state.id, state })),
            ];
        };
    },
}) as unknown as SdkComponent<VectorTileLayerProps>;
