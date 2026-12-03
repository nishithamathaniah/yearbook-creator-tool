# Yearbook Creator

A browser tool for filling a designed yearbook/magazine layout with photos and text, then exporting a print-ready A4 PDF.

The **layout is not built into the tool**. You design pages elsewhere and export them as a "design file" (see below). The tool loads that file, so changing the layout never needs a code change. You load the new design, and your photos and text edits are put back onto it.

## Run it

```bash
npm start            # then open http://localhost:8080
```

No install step and no dependencies. It is plain HTML/JS, so any static web host works too.

## Using it

1. **Open the design**: *Open .zip…* (or drop the zip on the window). Use the design export with `layout.json`, `pages/` and `photos/`.
2. **Photos**: hover any photo to *Replace* it, or drag a photo file onto it. Dashed boxes (portraits, artwork, prizes…) are empty slots: click or drop a photo on them. *Move / crop* lets you drag a photo to choose which part shows. Big photos are resized to 2400 px on the long side, which is enough for A4 print.
3. **Text**: click any text on a page and type. Pasted text is pasted as plain text so it keeps the design's fonts.
4. **Checks**: text that no longer fits is highlighted. The left sidebar shows, for each page, how many photo boxes are still empty.
5. **Export PDF**: the print window opens. Pick *Save as PDF*, A4, margins *None*, *Background graphics* on. You get one PDF page per design page.
6. **Back up / move to another computer**: *File → Save project file*. This saves one .zip with the design, your photos and your edits. Open it on any computer with *File → Open*.

Your work saves automatically in this browser (IndexedDB) on this computer. Save a project file regularly as a backup.

## Changing the layout

Edit the design, export it again in the same format and open the new .zip. The tool then:

- puts each photo back by its slot id (`data-slot="p11-s3"`)
- puts each text edit back by the original text it replaced (so restyling or moving text is fine)
- puts photos in dashed boxes back by the box label, or by order on the page if the label changed
- lists anything that has no place in the new layout (*Review*), so nothing is lost silently

## Design file format

```
layout.json      {"pages":[{"page":1,"file":"pages/p01.html","title":"…"}, …]}   (optional)
pages/pNN.html   one A4 page each (794 × 1123 px), inline CSS, Google Fonts
photos/…         images referenced by the pages (relative paths)
```

What the tool recognises in a page:

| In the page | Becomes |
|---|---|
| `<img data-slot="pNN-sK">` | replaceable photo |
| element with a **dashed** border holding only a label | empty photo box |
| any text | editable text |

Auto-fit when a new photo is added (from the design rules):

- Photo in a frame with `flex-grow` inside a flex row: the frame's `flex-grow` becomes the photo's aspect ratio, so the row re-balances with no white bars.
- `<img style="width:100%; height:NNNpx">` (class photos): height = width ÷ aspect, so the photo is never cropped. It can grow to at most 1.4× the design height so the page can't overflow.
- Anything else: the box keeps its size and the photo is cropped (`object-fit: cover`). Use *Move / crop* to choose what shows.

## Privacy

Design files and photos are **not** stored in this repository (`.gitignore` excludes `*.zip`, `design/`, `photos/`). This repository is public, and the photos are of students.

## Code

| File | What it does |
|---|---|
| `js/app.js` | UI: open/save, photo toolbar, sidebar, autosave, print |
| `js/page.js` | renders a page into a shadow root, finds photo slots, empty boxes and text, applies saved content |
| `js/design.js` | reads a design export (`layout.json`, pages) |
| `js/zip.js` | zip reader/writer (no dependencies) |
| `js/store.js` | IndexedDB storage |
