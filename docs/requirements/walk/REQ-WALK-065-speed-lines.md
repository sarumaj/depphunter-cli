---
id: REQ-WALK-065
title: Flying draws speed lines and blurs the edges
scope: walk
type: functional
priority: may
status: implemented
verification:
  - ui
  - manual
---

## Statement

While the finishing pass is on (REQ-MAP-071) and the walker is in the air -
flying, falling or under the parachute - faster than 5 units a second, walk
mode **shall** draw thin speed lines at the edges of the view, streaming out
from where the walker is heading and redrawn twelve times a second, and
**shall** blur the edges of the picture along the same rays while the middle
stays sharp; both **shall** grow with speed up to 22 units a second. The held
tool **shall** stay sharp. On the ground, in the water and with
`prefers-reduced-motion: reduce` neither **shall** be drawn.

## Rationale

Speed in the air is otherwise read only off the ground going by far below;
lines on twos, as a comic draws them, say it without hiding what is ahead.

## Acceptance criteria

1. Flying fast with the jet pack draws lines at the edges that change a dozen
   times a second, and the middle of the view stays sharp.
2. Standing, walking or swimming draws none.
3. With reduced motion, flying draws none.
