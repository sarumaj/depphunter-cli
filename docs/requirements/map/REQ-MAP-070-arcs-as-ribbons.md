---
id: REQ-MAP-070
title: Arcs are ribbons that show their direction by shape
scope: map
type: functional
priority: should
status: implemented
verification:
  - ui
  - manual
---

## Statement

With WebGL, a selection's arcs **shall** be drawn as camera-facing ribbons, all
of them in one draw call: a solid core never narrower than about 1.6 CSS pixels,
which grows fainter rather than wider where the arc would be thinner, a soft
halo that glows over a dark map and is painted over a light one, chevrons along
the core pointing at the target, and an arrow head before the target. For two
seconds after a selection the chevrons **shall** flow toward the targets and
then stop; with `prefers-reduced-motion: reduce` they **shall** stand still from
the start. The map without WebGL **shall** keep drawing arcs as lines with a cone
at the target (REQ-MAP-066).

## Rationale

Tubes with a cone each cost two draw calls an arc and thin to broken dashes when
the map is zoomed out; a bundle of dark tubes reads as a hairball. Chevrons say
which way an arc runs without relying on its color (REQ-A11Y-002), and a flow
that stops keeps the map still at rest.

## Acceptance criteria

1. Selecting a module with many arcs adds one draw call, not two per arc.
2. Zoomed far out, the arcs stay continuous lines.
3. The chevrons point from the selection to what it imports, and from the
   modules that import it to the selection.
4. The chevrons move for about two seconds after a selection and then stop; with
   reduced motion they never move.
