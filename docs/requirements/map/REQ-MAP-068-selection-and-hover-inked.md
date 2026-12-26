---
id: REQ-MAP-068
title: The selection and what is pointed at are inked
scope: map
type: functional
priority: should
status: implemented
verification:
  - ui
  - manual
---

## Statement

On the isometric map drawn with WebGL, the selected box **shall** be drawn with
an ink line about 2 CSS pixels wide around its outline, and the box under the
pointer with one about 1 pixel wide, at every zoom. The line **shall** be in the
theme's text color (dark in the light theme, light in the dark one), around the
tiers of a setback tower as well as its shaft, and hidden where something stands
in front of it. Walk mode **shall** keep its own outline (REQ-WALK-020) instead,
the map without WebGL (REQ-MAP-066) **shall** draw no ink line, and a picture
taken plainly (REQ-HUNT-040) **shall** have none.

## Rationale

The dimming around a selection says what is selected by color alone
(REQ-A11Y-002); an outline of constant width says it by shape, at any zoom, and
tells the building pointed at from its neighbors before it is clicked.

## Acceptance criteria

1. Selecting a building draws a 2-pixel ink line around it; zooming in or out
   keeps the line as wide on screen.
2. Pointing at another building draws a thinner line around that one, which
   goes when the pointer leaves it.
3. The line is dark in the light theme and light in the dark one.
4. In walk mode, under `?flat`, and in a photograph or a plain screenshot there
   is no ink line.
