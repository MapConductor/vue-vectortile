# @mapconductor/vue-vectortile

Draws a MapLibre vector style on any MapConductor Vue map. The renderer is
`@mapconductor/js-vectortile`; this package adds `<VectorTileLayer>`.

```vue
<script setup lang="ts">
import { VectorTileLayer } from '@mapconductor/vue-vectortile';
import { LayerRole, buildStyleRules } from '@mapconductor/js-vectorstyle';

const rules = buildStyleRules((r) => r.role(LayerRole.building, { visible: false }));
</script>

<template>
  <LeafletMapView :state="state">
    <VectorTileLayer style="https://example.com/style.json" :rules="rules" :opacity="0.9"
      @diagnostics="(messages) => console.warn(messages)" />
  </LeafletMapView>
</template>
```

Same props as react-vectortile's `VectorTileLayer` (`style`, `rules`, `tileSize`, `opacity`,
`visible`, `maxZoom`, `headers`, `onDiagnostics`, `asBasemap`). Tiles are rendered in a module
Web Worker and served through the local tile server, so `/tile-sw.js` has to be served and the
bundler has to emit ES-module workers (`worker: { format: 'es' }` in Vite).
