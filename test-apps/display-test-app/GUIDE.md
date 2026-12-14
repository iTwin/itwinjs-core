# Display Test App field guide

Use Display Test App (DTA) to open an iModel, change how it looks, test editing and inspect what the renderer does. Start with a read-only model. **Display changes affect a view; editing commands can save changes to disk.**

| I want to… | Start here |
| --- | --- |
| Open a local file, a hub briefcase or an example | [Launch and open](#launch-and-open) |
| Find a control, navigate, snap or measure | [Find your way around](#find-your-way-around) |
| Compare two views or replay a flight | [Windows and comparisons](#windows-and-comparisons) |
| Change lighting, model visibility or display transforms | [Appearance](#appearance) |
| Cut sections, add terrain or inspect reality data | [Clips, maps and reality](#clips-maps-and-reality) |
| Move elements, draw lines or test coordinate precision | [Editing](#editing) |
| Capture an image, load glTF or add annotations | [Images, markup and examples](#images-markup-and-examples) |
| Inspect FPS, tile requests, graphics or shaders | [Rendering diagnostics](#rendering-diagnostics) |
| Repeat a test or find more commands | [Macros and command discovery](#macros-and-command-discovery) |

## Launch and open

From the repository root, run `rush install` if dependencies are missing. Then:

```sh
rush build -t display-test-app
cd test-apps/display-test-app
```

| Target | Start from this directory |
| --- | --- |
| Electron | `rushx start` launches Vite and the desktop app. |
| Browser | `rushx start:servers` starts both servers. Open <http://localhost:3000>. `rushx start:webserver` alone omits the backend. |
| Mobile | `rushx start:mobile` serves the frontend on the network. Launch the native host separately. See [iOS setup](./README.md#running-in-ios) and the [Android project](./android/). |

Run one target at a time. Stop local servers with Ctrl+C. Restart after changing the environment or backend. For a first local run, **remove** `IMJS_READ_WRITE` and `IMJS_STANDALONE_SIGNIN` from the shell and DTA's `.env` and `.env.local` files. Setting either to `0` still enables it. Example for a POSIX shell:

```sh
IMJS_NO_ELECTRON_AUTH=1 IMJS_STANDALONE_FILENAME="$PWD/test-models/JoesHouse.bim" rushx start
```

- **Local file:** Use **Open iModel from disk** or `dta file open` with an optional filename. `IMJS_STANDALONE_FILENAME` takes an absolute path on the backend. `IMJS_STANDALONE_VIEWNAME` selects a saved view. For the browser picker, set `IMJS_STANDALONE_FILEPATH` to the exact containing directory, not its parent.
- **Hub:** Configure [authentication](./README.md#environment-variables), remove the local filename and `IMJS_NO_ELECTRON_AUTH`, and use `dta signin`. **Open iModel from hub** takes iTwin and iModel IDs and may download a briefcase. For startup, set `IMJS_STANDALONE_SIGNIN`, `IMJS_ITWIN_ID` and `IMJS_IMODEL_ID`. Use `dta signout` when done.
- **No viewport selected:** The toolbar offers **Open Blank Connection** for maps and reality data, plus **Analysis Style Example**, **Decoration Geometry Example** and **Cesium Renderer Example**. Close all viewers to return here.
- **File lifecycle:** `dta file reopen` reopens the first viewer's file. `dta file close` closes **all** viewers. `dta shutdown` tears down the frontend for debugging. `dta exit` requests app/backend shutdown, not just a window close.

## Find your way around

Press **backtick** to focus the key-in field, type part of a command and press **Enter** to run it. **Esc** leaves the field. Examples below use English key-ins. Replace placeholders such as `<id>` with real values; don't type the brackets. Quote arguments containing spaces.

| Where | What to do |
| --- | --- |
| Top strip | Enter key-ins, enable **FPS**, select a snap mode and watch the tile-loading indicator. The indicator covers all viewports. |
| Toolbar | Hover over an icon for its name. Click to run a tool or open its panel. Controls change with the view type and configuration. |
| Viewport | A gold border marks the selected viewport. The bright title bar marks the focused window. In `[ 2 ] View name <0x4e>`, `2` identifies the viewport; `0x4e` is the view definition, not a viewport ID. |
| Bottom strip and Notifications | Follow prompts for the next point, element or reset. Check Notifications for errors and results. A reset is usually a right-click. |

**Navigate:** Pick a named view, then use **Fit view**, **Window area**, **Rotate**, **Standard rotations** or **Walk**. Try `pan view`, `zoom`, `fly`, `look` and `camera toggle`. **View undo** and **View redo** retrace camera changes, not model edits.

**Inspect:** Use **Element selection** across iModels, or `select elements` for ordinary selection. `dta zoom selected p=10` frames the selection with padding; `m=1` requests margins, and `l`, `r`, `t`, `b` set individual sides. Use **Measure distance** or type `measure` for area, length, volume, point and location tools.

**Snap:** Choose Keypoint, Nearest, Center, Origin, Intersection, Perpendicular Point, Tangent Point or Multi-snap. `dta drawing aid points` tests point input. Type `accudraw` for axis locks, distance, angle, origin and rotations, or `define acs` to set coordinates by points or element. `dta grid settings spacing=1 lock=1` changes grid spacing and lock; ratio, grids per reference and orientation are also available.

**AccuDraw shortcuts:** When AccuDraw is enabled, focus the view rather than the key-in field. Press O for origin, M for mode, X/Y/Z for axis locks, D for distance, A for angle and L for smart lock. R opens rotation choices. Q opens more options including ACS setup, units, rounding and a one-shot perpendicular snap.

## Windows and comparisons

**Try this:** With viewport 1 selected, enter each line separately. Substitute the IDs in your title bars. Clone the view, dock the two windows side by side, then link camera movement while allowing different display settings.

```text
vp clone 1
win dock l 1
win dock r 2
dta frustum sync 1 2
```

Use `dta frustum sync` without arguments to disconnect. `dta viewport sync 1 2` synchronizes the whole view instead. Both accept `all` or at least two separate viewport IDs. Disconnect before switching sync modes. The key-in `vp clone` needs an explicit numeric ID in this build; the keyboard shortcut does not.

| Action | Mouse or shortcut | Key-in |
| --- | --- | --- |
| Clone the focused viewer | `Ctrl+\` | `vp clone <viewportId>` |
| Move or size | Drag the title or upper-right triangle | `win resize 800 600 2` |
| Focus previous / next | `Ctrl+[` / `Ctrl+]` | `win focus 2` |
| Dock left / right / bottom / top | `Ctrl+H` / `Ctrl+L` / `Ctrl+J` / `Ctrl+K` | `win dock lt 2` combines left and top |
| Maximize / undock | `Ctrl+I` / `Ctrl+M`, or double-click the title | `win max 2` / `win restore 2` |
| Pin above other windows | `Ctrl+P`; the resize marker turns red | — |
| Close one window | Upper-left cross or `Ctrl+` plus the vertical-bar key | `win close 2` |
| Focus Notifications | `Ctrl+N` if the browser does not intercept it | — |

Omit the final window ID to target the focused window. `win create id=notes title=Notes width=400 height=300` creates a test window, not a new model view.

- **External saved views:** Name and create a view, then recall, update or delete it. **Saved camera paths** lets you create, record, play, stop and delete a path. Replay the same path for comparisons.
- **Animation / solar time:** Use play, duration and the slider. A schedule takes precedence over analysis animation, then 3D solar time. `dta timepoint comparison` toggles a split comparison in a spatial view with a time point or schedule.
- **Linked models:** `dta link imodel` opens a picker and displays the linked iModel's 3D models in the active view. `dta unlink imodels` removes these links. Check visibility and selection on both sides.

## Appearance

| Goal | Controls and key-ins |
| --- | --- |
| Show or hide content | **Models** in 3D, **Categories**, then **View settings** → view flags. Try `fdt isolate selection` and `fdt clear isolate`. |
| Compare render modes | In **View settings**, switch Wireframe, Solid Fill, Hidden Line and Smooth Shade. Change rendering presets, display style, visible/hidden edges, weights, colors and transparency threshold. |
| Change light or analysis | Adjust environment, sky, atmosphere, lighting, shadows, ambient occlusion and thematic display. Use **Contour display** to group subcategory IDs and style major/minor contours. |
| Test highlighting or picking | **Override feature symbology** sets color, line style, material handling, emphasis and locatability. Apply to the selection or defaults, then **Clear all**. Non-locatable features are deliberately harder to pick. |
| Change displayed coordinates only | `dta model transform x=1 p=45 s=0.5` translates, pitches and uniformly scales displayed models. Use integer `x/y/z`, pitch `p` and roll `r` in degrees; `b=1` changes composition order. `dta model scale x=2 y=1 z=1` scales by axis. |
| Remove display transforms | `dta model transform clear` targets currently viewed models; `dta model transform disable` removes the transform provider's overrides across models. These do not undo saved edits. |
| Change quantity formatting | **Load Format Set from JSON file** opens the format picker. |

## Clips, maps and reality

- **Sectioning tools:** Choose Plane, Range, Element, Shape or Geometry. **Define** the clip, **Edit** its handles or **Clear** it. Use **Add Panel** and **Negate Plane** for spatial comparisons. `dta clip element geometry` derives a clip from selected geometry.
- **Model clips:** `dta model clip` applies the current view clip to displayed spatial models and removes the view clip. With no view clip it clears their assignments. Two registered tools share this spelling; the apply tool registers first. Do not rely on the other behavior.
- **Containment:** `dta classifyclip selected` colors inside green, outside red and overlapping blue. Append `inside` for a binary result. Run without a clip or selection to clear. Turn off clip volume temporarily to select outside features.
- **Imagery and terrain:** In **View settings**, choose imagery, globe or plane, bias, terrain origin and exaggeration. The **Google Maps** panel requires its UI configuration. Type `fdt attach` for map layers and overlays, `fdt set map` for visibility and masks, or `mlt map feature info` for map inspection. Some providers need credentials.
- **Reality data:** `fdt attach reality model` is a general entry point. `dta attach reality <url>` uses the custom provider configured by `IMJS_REALITY_DATA_KEY`. `dta add seequent reality model` requires endpoint, organization, workspace, object and access token in that order. Keep credentials out of shared macros, logs and screenshots.
- **Reality appearance:** Use **Spatial Classification** in 3D to choose a reality model and classifier. `dta reality model settings` opens display settings. **Point cloud settings** adjusts voxel/pixel sizing, color and eye-dome lighting.
- **Interactive demos:** `dta drape terrain` lets you select a surface and draw a line on it. `dta classify` places classifier spheres on a reality model; `dta clip mask` places a planar mask on a map or terrain. Right-click to apply. See [radius, inside/outside, inversion and transparency options](./README.md#key-ins).

## Editing

> **Use a disposable, editable standalone copy or a writable briefcase.** `dta move element` saves changes. Leaving the editing scope does not roll them back. Never run the precision demo against a model you need to keep.

1. Set `IMJS_READ_WRITE=1` and, for a shared-channel fixture, `IMJS_ALLOWED_CHANNELS=shared`. Restart and check for **[ R/W ]** in the title. A failed writable open may fall back to a read-only snapshot.
2. Run `dta edit`. Check for **[ EDIT ]**. Select an editable element. `dta move element x=1` moves the selection; `dta move element e=0x123 y=-1` targets one ID. Replace `0x123` with a valid element ID.
3. For new lines, check the target. DTA can default to the first displayed model and category. Use `dta editor settings m=<modelId> c=<categoryId>` to choose a writable model and spatial category. Run `dta place line string`, click successive points, then right-click to finish.
4. Pan, pick the changed geometry, and inspect a second viewport. Try `editor undo single` and `editor redo`. Run `dta edit` again to return to static tiles. Check that the final geometry appears once and is still selectable.

Other operations:

- `dta create section drawing "Test section"` creates a drawing from the current spatial view. Turn the camera off first. Type `hypermodeling` to explore section markers, graphics and configuration.
- `dta repro jagged curves` creates distant geometry and can change project extents. Compare the default with `dta repro jagged curves threshold=10000` on separate copies to test relative-coordinate precision.
- `editor project location` and `editor project geolocation` expose project extent and location tools. **Save** persists changes.
- `dta pull` merges hub changes. `dta push "Description"` publishes changes from an authorized briefcase. Neither is needed for local testing.

## Images, markup and examples

| Key-in | What to expect |
| --- | --- |
| `dta save image w=1280 h=720` | Open a PNG. Use `d=768` for a square, `c=1` for clipboard, `o=1` to omit canvas decorations. |
| `dta markup` / `dta markupselect` | Toggle markup, then use the test selection tool. Keys: A arrow, C circle, D distance, E ellipse, L line, O cloud, P polygon, R rectangle, S sketch, T text, 1/2 symbols. |
| `dta text help` | List text annotation commands. Start with `dta text init`. Import/export, insert/update/delete, text styles and format sets use Electron IPC. Browser support is limited to help, init, clear and debug. |
| `dta gltf` | Pick a self-contained asset or pass `u=<url>`. Compare `i=100` instances with `i=100 f=1` uninstanced. Options include scale, color, rotation and viewport render mode. |
| `dta incident markers` / `dta path decoration` | Toggle marker or path examples. |
| `dta aspect skew decorator` | Show a test curve. Change `fdt aspect skew` and compare `a=0` with `a=1` for stroke detail. |

## Rendering diagnostics

**Quick comparison:** Open the same saved view at the same window size. Wait for tiles, play the same camera path and run `dta record fps 300`. Repeat after highlighting a large selection. Record the runtime, model, display style, resolution and warm/cold state. FPS does **not** measure save-to-frame latency.

| Question | Tool |
| --- | --- |
| What is using memory or GPU time? | Open **Debug info** for the selected viewport. Inspect tile statistics, tile memory, render commands, memory tracking, GPU profiling where supported and active tool settings. |
| How long are frames taking? | `dta record fps` records 150 frames by default. `dta framestats` toggles console reporting for current viewports; it clears existing frame-stat listeners when turning them off. |
| What is loading? | `fdt tile bounds`, `fdt tiletree bounds`, `fdt tile requests`, `fdt time tile load` and `fdt reality bounds`. `dta shadow tiles on` displays the selected view's shadow tiles in other views. Use `off` to stop. |
| How big are the tiles? | Run `dta record tilesize on`, navigate to request new tiles, then `dta record tilesize off` to copy encoded iMdl sizes as CSV. These are not GPU memory sizes. |
| Can I force a reload? | `dta refresh tiles` refreshes modified-model graphics. `dta purge tiletrees` purges trees and refreshes. Supply space-separated model IDs to limit scope. Neither proves every cache is cold. |
| Can I reproduce a request? | `dta gen tile m=<modelId> c=<contentId>` needs a loaded matching tree. `dta gen graphics e=<elementId> t=-2` requests one element at log₁₀ tolerance −2. These are debugger aids, not placement commands. |
| Which shaders ran? | Set `IMJS_DEBUG_SHADERS` before launch. `dta output shaders gu d=/tmp/shaders/` writes used GLSL programs. Supply an existing, writable output directory with a trailing separator. See [shader options](./README.md#key-ins). `fdt webgl report compatibility` reports renderer capabilities. |
| Is local IPC working? | `dta invoke frontend ipc` exercises a backend-to-frontend round trip that reports renderer dimensions. It is not a throughput test. |

## Macros and command discovery

For repeatable key-ins, save a backend-readable file with **one command per line**. Use a `.txt` extension, no comments or blank lines. Example for a session whose initial viewer is 1 and next viewer is 2:

```text
vp clone 1
win dock l 1
win dock r 2
dta frustum sync 1 2
```

Run `dta macro "/path/to/compare.txt"` or set `IMJS_STARTUP_MACRO` before launch. Commands run sequentially, but a completed key-in does **not** mean tiles finished loading. Test interactively first: errors can open modal dialogs. For a programmatic approach see [WebMCP feasibility and the tested browser example](./WEBMCP.md).

### Find every command in your build

This guide covers the DTA-specific key-ins and UI. Other packages add tools: try `fdt` for rendering, screen effects, map layers, feature overrides, tile and memory diagnostics; `measure`, `accudraw` and `viewclip` for core tools; `editor`, `hypermodeling` and `mlt` for extensions. Availability depends on the runtime and current model.

In a **development** renderer console, list the live registry instead of guessing from translation files. Change `prefix` to narrow the list. A registered tool can still require a specific view, host or permission.

```js
const prefix = ""; // For example: "fdt " or "dta "
console.table(window.iModelAppForDebugger.tools.getToolList()
  .filter(tool => tool.englishKeyin.toLowerCase().startsWith(prefix))
  .map(tool => ({ command: tool.englishKeyin, id: tool.toolId, min: tool.minArgs, max: tool.maxArgs })));
```

In the checked browser build, 288 entries were visible. Of these, 64 entries had 63 distinct `dta`, `win` or `vp` commands. `dta version compare`, `dta attach view`, `dta detach views`, `dta select` and `dta hypermodeling` were not registered. Use the live list when an older example disagrees.

For configuration, platform debugging and adding a tool, see the [developer README](./README.md). The registration list is in [App.ts](./src/frontend/App.ts); English labels are in [SVTTools.json](./public/locales/en/SVTTools.json).
