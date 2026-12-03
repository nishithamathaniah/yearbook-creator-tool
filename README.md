# Yearbook Creator

An online tool for filling a designed yearbook layout with photos and text, together, then exporting a print-ready A4 PDF.

- **Works together:** several people can edit at once from any device. Changes appear for everyone within a few seconds, and you can see who is on which page.
- **Always saved:** every change is saved to the server as you go. Close the browser, open it on another device, and everything is there.
- **Layout lives outside the tool:** you design pages elsewhere and upload the export. Change the layout and upload again: all photos and text edits are carried over.

## Using it

1. **Sign in** with your name and the shared passcode.
2. **Upload the layout** (first time): the .zip with `layout.json`, `pages/` and `photos/`.
3. **Photos:** hover (or tap) a photo for its toolbar: *Replace*, *Reposition* (drag to choose what shows), *Remove* (leaves an empty box for a new photo), *Original* (puts the layout's photo back), *Delete box* (removes the whole frame). You can also drop a photo file onto a box.
4. **Text:** click any text on a page and type. While a text box is selected, *Remove text box* takes it off the page.
5. **Add things (like Canva):** *Add* in the bottom bar puts a heading, text, handwritten text, a shape, a line, a photo or a sticky note on the current page. Drag to move, use the corner handles to resize, the top handle to rotate (it snaps to the page centre and to 45°). The toolbar above it changes font, size, bold, italic, alignment, colour and rounded corners, and brings it forward or back, duplicates or deletes it. Double-click (or tap again) to edit text.
6. **Remove parts of the design:** click any decoration or frame on a page and choose *Remove*. Removed parts can be put back with *Restore* above the page.
7. **Undo / Redo:** the arrows in the bottom bar, or ⌘Z / ⇧⌘Z (Ctrl on Windows). Keyboard: Delete removes the selection, arrows nudge (Shift = 10 px), ⌘D duplicates, Esc deselects.
8. **Notes (Apple Pencil):** tap *Notes* in the bottom bar. Apple Pencil writes on the page while your finger still scrolls (the hand button lets a finger draw too). Choose pen colours, highlighter or eraser, or *Sticky* and tap where a note should go. The *Notes* button at the top lists every note and page with pencil marks: tick notes off as done, jump to the page, or clear marks. Notes are shared with everyone but **never printed**.
9. **Checklist** (top centre): how many photos are still to add and where text doesn't fit. Click it to jump to the next page that needs attention.
10. **Export PDF:** use *Save as PDF*, A4, margins *None*, *Background graphics* on.
11. **⋯ menu:** upload a new layout, download a backup (layout + photos + edits in one .zip), restore from a backup, sign out.

## How saving works with several people

Each photo slot, text box, added element, pencil stroke, sticky note and removed design part is saved separately. Two people working on different things never overwrite each other. If two people change the very same text box, the last save wins. While you're typing in a box, other people's changes to that box wait until you leave it.

## Hosting (Vercel)

| Piece | What | Settings |
|---|---|---|
| Static app | `index.html`, `css/`, `js/` | |
| Functions | `api/*.js` | |
| Shared state | Upstash Redis (Vercel Marketplace) | `KV_REST_API_URL`, `KV_REST_API_TOKEN` |
| Photos and layouts | Vercel Blob, **private** store | `BLOB_READ_WRITE_TOKEN` |
| Sign-in | shared passcode | `APP_PASSWORD` |

Until all of these are connected, the site shows an "Almost ready" page saying which one is missing. Changing `APP_PASSWORD` (and redeploying) signs everyone out.

Photos are only served to signed-in people, through `/api/file`.

## Running locally

```bash
npm install
npm start            # http://localhost:8080, passcode "yearbook" (or set APP_PASSWORD)
```

Without the Redis/Blob settings, data is kept in `./.data/`. This is fine for trying it on one computer.

## Layout file format

```
layout.json      {"pages":[{"page":1,"file":"pages/p01.html","title":"…"}, …]}   (optional)
pages/pNN.html   one A4 page each (794 × 1123 px), inline CSS, Google Fonts
photos/…         images referenced by the pages (relative paths)
```

| In the page | Becomes |
|---|---|
| `<img data-slot="pNN-sK">` | replaceable photo |
| element with a **dashed** border holding only a label | empty photo box |
| any text | editable text |
| footer text "Name · Section" | the section the page is grouped under in the sidebar |

Auto-fit for new photos: frames in a flex row get `flex-grow` = the photo's aspect ratio, so rows re-balance. Photos with a fixed pixel height and 100% width (class photos) get height = width ÷ aspect, up to 1.4× the design height. Everything else is cropped to fill, and you can use *Reposition* to choose what shows.

When a new layout is uploaded, edits are matched by slot id, by original text, and by empty-box label (or by order on the page if a label changed). Anything left over is listed under "left over from the old layout" in the checklist.

## Code

| File | What it does |
|---|---|
| `js/app.js` | UI: sign-in, navigation, photo toolbar, checklist, people, upload/backup/restore, print |
| `js/sync.js` | saving queue and live sync with the server |
| `js/page.js` | renders a page into a shadow root, finds photo slots, empty boxes and text, applies changes |
| `js/layers.js` | what sits on top of a page: added elements (move, resize, rotate), pencil notes, sticky notes, removed design parts |
| `js/design.js` | reads a layout export |
| `js/zip.js` | zip reader/writer |
| `api/_lib.js` | sign-in cookies, Redis (atomic Lua scripts), Blob storage, local fallback |
| `api/*.js` | `login`, `logout`, `me`, `sync`, `change`, `upload`, `file` |

Saved items: `design`, `photo:<slot>`, `text:pNN:<n>|<original text>`, `el:pNN:<id>` (added element), `ink:pNN:<id>` (pencil stroke), `note:pNN:<id>` (sticky note), `hide:pNN:<path>` (removed design part, by its position in the page's HTML). If a new layout changes a page's structure, a removed part may point at a different element; use *Restore* on that page.

## Privacy

Layouts and photos are **not** stored in this repository (`.gitignore` excludes `*.zip`, `design/`, `photos/`, `.data/`). The repository is public, and the photos are of students.
