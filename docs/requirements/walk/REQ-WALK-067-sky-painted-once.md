---
id: REQ-WALK-067
title: Walk mode's sky is painted once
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

Walk mode **shall** paint its sky into a picture when the street is entered and
again only when the style, the theme's sky colors or night change: what holds
still (the gradient, the glow round the sun, the galaxy's band and nebulae) in
one equirectangular half, and the clouds as a layer in the other, their light
laid on in four flat tones; each half 2048 by 1024 pixels, 1024 by 512 where
the pointer is coarse or the GPU is drawn in software. The painting **shall** be
done a sixteenth a frame, the sky worked out live until it is finished, so that
no frame waits for all of it. Each frame **shall** then look the sky up in that
picture, the clouds turned round the sky as far as the wind has blown them and
the rest held still, and **shall** draw only the stars and the sun's disc live
over it. Where the GPU cannot draw into half floats the sky **shall** be worked
out live as before. With `prefers-reduced-motion: reduce` the clouds **shall
not** drift.

## Rationale

The sky was worked out from noise for every pixel it covers in every frame,
which in walk mode is most of the screen; a picture painted once costs one
lookup a pixel, and painting it once leaves room to lay the clouds on in flat
tones, as an illustration does. The stars and the disc are finer than the
picture's texels, and stay sharp drawn live.

## Acceptance criteria

1. Entering walk mode paints the sky once; walking about paints nothing more.
2. Changing the theme or the style while walking paints it again.
3. Clouds show flat tones of light and shade, and drift with the wind.
4. Stars and the sun's disc are as sharp as before.
