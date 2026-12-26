---
id: REQ-MAP-071
title: An optional finishing pass makes light glow and never grades color
scope: map
type: functional
priority: should
status: implemented
verification:
  - unit
  - ui
  - manual
---

## Statement

With WebGL and the setting `glow` (`--glow`, the **Glow** menu, `ui.glow`) at
`auto` or `on`, the map and walk mode **shall** be drawn through a finishing
pass: what gives light (the galaxy's glow, lit windows at night, lamp glows,
fires, the halos of the selection's arcs on a dark map) **shall** bloom into its
surroundings and nothing else **shall**; the picture **shall** be dithered by
half an 8-bit step and its corners darkened by at most 7 %, by the same share in
every channel. The pass **shall not** change any hue: no grading, split toning
or saturation. `auto` **shall** leave the bloom out of frames drawn below full
resolution (REQ-PERF-011); `off` **shall** draw the scene straight to the
screen, exactly as without the pass. Without WebGL the menu **shall** be
disabled. The pass **shall** cost nothing while the map is at rest.

## Rationale

Lamps, conduits and fires are lights, and a light that does not spill reads as
paint; gradients over a large sky band in eight bits. The data palette is
validated as it is painted (REQ-A11Y-001, REQ-MAP-051), so anything the pass
does to color has to be the same share of every channel.

## Acceptance criteria

1. In the galaxy style, or at night, the conduits, lamps and lit windows glow;
   the roofs and walls of buildings do not, in any theme.
2. A building's color sampled away from any light and the corners is the same
   with `glow` on and off, give or take the dither.
3. With `glow` off the frame is drawn without the pass (one draw of the scene
   to the canvas).
4. `--glow dazzle` is refused; the setting is saved with the view.
