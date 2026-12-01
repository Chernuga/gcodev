# G-code Visualiser

A browser-based G-code viewer that separates a print into its actual structures instead of
drawing one undifferentiated blob of extrusion.

![preview](docs/preview.png)

## What it shows

| Category | Colour | Meaning |
| --- | --- | --- |
| Outer wall | red | external perimeter / outer wall |
| Inner wall | orange | inner perimeters, walls facing an internal void |
| Top | yellow | solid surface exposed to air above |
| Bottom | purple | solid surface exposed below |
| Infill | cyan | sparse infill, internal solid infill, gap fill |
| Travel | blue | non-extruding moves |

Each category can be toggled from the legend, and the viewer reports how many metres of
filament went into each one.

## Timeline

Two sliders scrub the print in time:

- the **left rail** picks the layer (1 … N);
- the **bottom slider** scrubs within that layer.

Dragging either drops into a print simulation: a single geometry built in true
print order, revealed up to the current segment, so you watch the nozzle fill the
layer. At the top of the range the view returns to the normal per-structure
render. **▶** plays the whole print at a realistic rate (derived from the file's
own time estimate), advancing layer by layer.

![mobile layout](docs/preview-mobile.png)

## How the structure is decided

Resolution is an explicit three-stage pipeline, and the UI reports the split:

1. **Syntax.** The header names the slicer (`PrusaSlicer`, `Cura`, `OrcaSlicer`,
   `Bambu Studio`, `Simplify3D`, `KISSlicer`, SuperSlicer), falling back to sniffing the
   comment vocabulary (`;TYPE:` vs `; FEATURE:` vs `; feature …`). This decides which
   comment dialect stage 2 should expect.
2. **Comments.** The encoded features are read through a normalised table, so
   `WALL-OUTER`, `Outer wall`, `External perimeter` and `Perimeter` all resolve to "wall",
   and `SKIN`, `SOLID INFILL`, `Top surface` resolve to their features. Cura's `SKIN` and
   Prusa's `Solid infill` mean *solid fill of unknown height*, so they are passed on.
3. **Geometry**, only for what stage 2 could not finish:
   - **walls vs fill**: closed extrusion loops are walls (used when a file has no wall comments);
   - **top/bottom**: a 0.5 mm occupancy grid measures how much of each segment has material
     above and below it;
   - **outer vs inner**: a flood fill from air through wall material marks every wall that
     can reach air.

The last point is the important one: outer/inner is topological, never the slicer's label.
A wall that is 2, 3 or 6 perimeters thick is one wall and all of it is **outer**; only a wall
sealed inside material (no path to air) is **inner**. In practice that makes inner walls rare —
they show up on parts with genuinely enclosed wall runs.

**WALLS → Perimeters decide** is the default: the slicer's own outer/inner labels are used, so the
2nd and later perimeters are inner walls. That is what makes the Inner group (and the print-order
feature) meaningful — the demo has `outer 1632 / inner 1728`, your average 2-perimeter part gets a
real inner group. **WALLS → Thick wall = outer** switches to the topological rule instead, where
any wall connected to air through wall material is outer; a 2, 3 or 6 perimeter wall then becomes
one outer wall and the inner group is usually empty. That is a legitimate choice, but it makes
several print orders indistinguishable, so the UI says so explicitly (`INNER 0`).

Only the layer that is actually exposed counts as top or bottom; the solid layers behind it
are internal solid infill, which is why a "3 top/bottom layers" print shows one top surface
and one bottom surface.

## Re-ordering the print

The order selector re-sequences each layer into Infill, Outer wall and Inner wall in any of the
six orders. Top and bottom solid fill travel with Infill, keeping their relative order.

A new order is applied **to the preview immediately**, not just to the exported file: the
timeline is rebuilt in the chosen sequence, so scrubbing and **▶** play the new order, and a
toast confirms the change. Switch **COLOUR → By print order** to paint each layer with a
blue→red ramp by position in the sequence — the quickest way to see what a re-order actually
changes (walls early, fill late, or the reverse).

**EXPORT** writes a complete G-code file: the original header/start block and footer/end block
are kept, every other line is regenerated in the chosen order with new travel moves between
paths. The rewrite switches to relative extrusion (`M83`) so each segment keeps exactly the
filament it had in the source, and it re-uses the slicer's own retraction settings (detected from
bare `G1 E-…` moves) on travels longer than 2 mm.

The exported file re-parses to the same structure as the original — same wall, top, bottom and
infill segment counts — so what you see is what you get.

## Transparency and draw order

Alpha blending cannot use the depth buffer, so the two transparent modes split the geometry
into one batch per layer (banded above ~700 layers) and give every batch an explicit
`renderOrder`, far to near. Layers are parallel planes, so ordering them by camera distance
is exact from any angle — orbit under the part and the order flips. Opaque modes stay merged
per category, because depth testing already resolves them.

![transparent](docs/preview-transparent.png)

## Performance

The parser scans lines with a hand-written number reader rather than `split()` + `parseFloat()`
per token, stores geometry in growable `Float32Array` buffers, and only builds occupancy
grids for layers that actually contain ambiguous fills. The included 24-layer demo parses in
about 20 ms.

## Running locally

```bash
npm start          # http://127.0.0.1:8123
npm test           # parser unit tests
npm run demo       # regenerate samples/demo.gcode
```

The UI keeps the viewport clear: only the layer rail, the time bar and two
buttons are on screen. Everything else lives behind **i** (stats, structure
breakdown, syntax report) and **⚙** (mode, print order, visibility, file actions),
so nothing is cropped on a phone. The canvas is sized from its container with
`100dvh` and safe-area insets rather than `100vh`.

Open `http://127.0.0.1:8123/?url=samples/demo.gcode` to load a model directly, or click
**DEMO**. Any CORS-readable URL works with `?url=`.

## Layout

```
index.html        markup + styles
src/parser.js     G-code parsing and structure classification
src/app.js        three.js viewer, legend, statistics
test/             parser unit tests
tools/            demo generator, static server, CDP screenshot helper
```

## Known limits

- Top/bottom is "exposed surface", not "part of the top/bottom shell". A top shell three
  layers thick has exactly one top surface.
- Geometric loop detection is a heuristic: a deliberately closed infill pattern (for
  example concentric infill) would be read as a wall when the file has no type comments.
- Arcs (`G2`/`G3`) are expanded to line segments; `R`-form arcs are supported alongside `I`/`J`.
