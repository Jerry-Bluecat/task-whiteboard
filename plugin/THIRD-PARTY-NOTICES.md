# Third-Party Notices

This plugin adapts select algorithms from the following open-source projects:

## perfect-freehand

- **Repository**: https://github.com/steveruizok/perfect-freehand
- **License**: MIT License (MIT)
- **Source files referenced**: `packages/perfect-freehand/src/{constants,vec,getStrokeRadius,simulatePressure,getStrokePoints,getStrokeOutlinePoints,getStroke}.ts`
- **Adapted in**: `plugin/ui/board.html` (`pfGetStrokePoints`, `pfGetStrokeOutlinePoints`, `pfGetStroke`, `pfGetSvgPathFromStroke`, vector and pressure helpers — freehand stroke outline generation for five brush styles)

### MIT License

Copyright (c) 2021 Stephen Ruiz

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## open-artifacts

- **Repository**: https://github.com/openartifactsai/open-artifacts
- **License**: Apache License, Version 2.0 (Apache-2.0)
- **Source files referenced**:
  - `packages/whiteboard-core/src/view-context.ts`
  - `packages/whiteboard-core/src/stroke-widths.ts`
  - `packages/whiteboard-core/src/stickers.ts`
  - `packages/whiteboard-core/src/attachments.ts`
  - `packages/whiteboard-core/src/sticker-hosts.ts`
  - `packages/whiteboard-core/src/table.ts`
  - `packages/whiteboard-core/src/image-crop.ts`
- **Adapted in**: `plugin/ui/board.html`
  - `FOLLOW_EASE_MS`, `easeCameraToward` — exponential eased camera glide for following agent edits (`view-context.ts`)
  - `encodeWidthFactor`, `decodeWidthCode`, `encodeStrokeWidths`, `normalizeStrokeWidths`, `strokeWidthFactors` — base-36 per-point stroke pressure encoding (`stroke-widths.ts`)
  - `STICKER_EMOJI`, `STICKER_PACKS` — sticker catalog & category groupings (`stickers.ts`)
  - `canHostSticker`, `findStickerHostForBox`, `getStickerEffectivePos` — sticker host hit-testing & following (`attachments.ts`, `sticker-hosts.ts`)
  - `parseTsvGrid`, `ASCII_GLYPH_WIDTHS`, `estimateCellTextWidthEm` — quoted TSV parsing & glyph-width column sizing (`table.ts`)
  - `DEFAULT_IMAGE_CROP`, `normalizeImageCrop`, `coverImageScale`, `imageCropRect`, `cropFromImageRect`, `panImageCrop`, `resizeImageCropFromCorner`, `cropImageToRect`, `resizeCropViewport`, `imageCropCss` — non-destructive image crop geometry and CSS transform (`image-crop.ts`)

### Apache License 2.0 Notice

Licensed under the Apache License, Version 2.0 (the "License"); you may not use
these files except in compliance with the License. You may obtain a copy of the
License at http://www.apache.org/licenses/LICENSE-2.0.

Unless required by applicable law or agreed to in writing, software distributed
under the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR
CONDITIONS OF ANY KIND, either express or implied. See the License for the
specific language governing permissions and limitations under the License.

## archyne

- **Repository**: https://github.com/archyne/archyne
- **License**: MIT License (MIT)
- **Source files referenced**:
  - `src/berths.ts`
  - `src/avoid.ts`
  - `src/jumps.ts`
  - `src/orthogonal.ts`
  - `src/routing.ts`
- **Adapted in**: `plugin/ui/board.html`
  - `archyneSpreadBerths`, `archyneStraightenNearlyLevel`, `archyneQuay` — face berth spreading and nearly-level edge straightening (`src/berths.ts`)
  - `archyneCrosses`, `archyneBlocked`, `archyneLengthInside`, `archyneSearchLattice`, `archyneRouteAround` — sparse obstacle-edge lattice A* orthogonal obstacle avoidance with soft container penalties and three-tier neighbourhood/clearance search (`src/avoid.ts`)
  - `archyneJumpsAlong` and crossing detection in `computeAllArrowGeometries` — orthogonal horizontal-over-vertical crossing detection (`src/jumps.ts`)
  - `archyneAxisOfSide`, `archyneOutward`, `archyneBestSides`, `archyneTidy` — dynamic face selection, outward vectors, and collinear point tidying (`src/orthogonal.ts`)
  - `buildOrthogonalPathWithJumps` — SVG horizontal jump arc path emission (`src/routing.ts`)

### MIT License

Copyright (c) 2026 Dario (dariodd)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
