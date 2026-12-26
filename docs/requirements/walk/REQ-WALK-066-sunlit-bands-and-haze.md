---
id: REQ-WALK-066
title: Walls are lit in two bands and the haze is warmed toward the sun
scope: walk
type: functional
priority: may
status: implemented
verification:
  - unit
  - ui
  - manual
---

## Statement

In walk mode, a wall facing the sun's side **shall** be drawn lit and a wall
facing away from it shaded, with a soft step between the two, in place of the
isometric map's fixed shade per face; the two bands **shall** scale a wall's
brightness alone, every channel by the same share, so that a data color keeps
its hue, and **shall** lie closer together at night. Only the ground's own
surfaces (land, streets, terraces) **shall** take a cool tint in their shade.
The fog **shall** be warmed toward the sun's color where the view looks toward
the sun and cooled a little below the eye, by less the darker the fog is.
Roofs, the isometric map and the map without WebGL **shall** be drawn as
before.

## Rationale

A street of boxes in fixed shades reads as plastic; a sunlit side and a shaded
side read as a place lit from somewhere, and haze that warms toward the sun
reads as air rather than as a gray wall. The data palette is validated as it is
painted (REQ-A11Y-001), so the light may change a building's brightness but not
its hue.

## Acceptance criteria

1. In walk mode by day, two walls of a building facing the sun are lighter than
   the other two, and the step between them is soft.
2. A building's color in the shade differs from its color in the sun by
   brightness only.
3. Looking toward the sun, far blocks fade into a warmer haze than looking away
   from it.
4. The isometric map looks as it did.
