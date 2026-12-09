# Carto ouvrages

Local web app to organise survey data of structures ("ouvrages") into
projects with unlimited nested categories, import it from Excel (.xlsx) and
GeoPackage (.gpkg), view it on a 2D map or on a georeferenced 3D model, edit
it, and export it back to Excel or GeoPackage.

Status: version 0.1.0 in development. The server API (import, editing,
export, 3D model storage) works; the browser interface (tree, import wizard,
map, 3D view) is the next step.

## Requirements

- Windows, macOS or Linux with **Node.js 22.13 or newer** (developed on Node 24).
- No database to install: data lives in one SQLite file (`data/carto.sqlite`).

## Start

```powershell
npm install
npm start
```

Then open http://localhost:3000. The server only listens on this computer
(127.0.0.1); other devices on the network cannot reach it.

Settings (optional) go in a `.env` file next to `package.json`; see
[.env.example](.env.example):

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port of the local server |
| `DATA_DIR` | `data` | Folder for the database, uploaded models, pending imports and backups |
| `MAX_UPLOAD_MB` | `50` | Largest accepted upload |

A copy of the database is saved to `data/backups/` at every start (last 10
kept).

## How it works

- **Projects → categories (any depth) → layers → points.** A layer is one
  imported sheet or GPKG table. Points keep their original coordinates and a
  GPS (WGS84) position for the map.
- **3D models** (self-contained `.glb`) are attached to a category and placed
  by position, height, rotation and scale.
- **Coordinate systems** built in: WGS84 (EPSG:4326), Belgian Lambert 72
  (EPSG:31370), Lambert 2008 (EPSG:3812), UTM 31N (EPSG:32631), Web Mercator
  (EPSG:3857). Others: paste a proj4 definition from epsg.io.
- **Import** is two steps: upload (the app shows sheets, columns and guesses
  the X/Y/Z columns and coordinate system), then commit with your choices.
  Rows with invalid coordinates are listed; the import is refused until you
  fix them or choose to skip them.
- **Export** of a layer, a category (with sub-categories) or a whole project,
  in any built-in coordinate system. Exporting in the layer's original system
  gives back the exact original coordinates.

## Testing

### Automated tests

```powershell
npm test
```

### Try the API by hand (until the interface exists)

1. Generate sample files (two Excel files and a 10 m cube) in `samples/`:

   ```powershell
   npm run samples
   ```

2. Start the server in one PowerShell window: `npm start`.

3. In a second PowerShell window, from the project folder, paste:

   ```powershell
   $api = "http://localhost:3000/api"
   $h = @{ Origin = "http://localhost:3000" }   # required on every POST/PATCH/DELETE
   $json = "application/json; charset=utf-8"

   # A project and a category
   $project  = Invoke-RestMethod -Method Post -Uri "$api/projects" -Headers $h -ContentType $json -Body (@{ name = "Pont test" } | ConvertTo-Json)
   $category = Invoke-RestMethod -Method Post -Uri "$api/projects/$($project.id)/categories" -Headers $h -ContentType $json -Body (@{ name = "Piles" } | ConvertTo-Json)

   # Step 1 of the import: upload and look at the preview
   $preview = curl.exe -s -H "Origin: http://localhost:3000" -F "file=@samples/reperes_lambert72.xlsx" "$api/imports" | ConvertFrom-Json
   $sheet = $preview.sources[0]
   $sheet.guessedMapping; $sheet.crsGuess

   # Step 2: commit, skipping the invalid row
   $commit = @{ categoryId = $category.id; skipInvalidRows = $true
                layers = @(@{ source = $sheet.name; name = "Repères"; crs = $sheet.crsGuess.suggestion; mapping = $sheet.guessedMapping }) } | ConvertTo-Json -Depth 5
   $result = Invoke-RestMethod -Method Post -Uri "$api/imports/$($preview.importId)/commit" -Headers $h -ContentType $json -Body ([Text.Encoding]::UTF8.GetBytes($commit))
   $result.summary; $result.summary.errors

   # Points, then exports (open them in Excel / QGIS)
   Invoke-RestMethod "$api/layers/$($result.layers[0].id)/points" | Format-Table sourceX, sourceY, longitude, latitude, attributes
   curl.exe -s -o export.xlsx "$api/export?format=xlsx&crs=EPSG:31370&projectId=$($project.id)"
   curl.exe -s -o export.gpkg "$api/export?format=gpkg&crs=EPSG:31370&projectId=$($project.id)"

   # A 3D model
   curl.exe -s -H "Origin: http://localhost:3000" -F "file=@samples/cube_10m.glb" "$api/categories/$($category.id)/models"
   ```

   Without `skipInvalidRows = $true` the commit is refused with HTTP 422 and
   the list of bad rows: that is the intended safety net.

4. Things worth checking with your own files:
   - an Excel export of yours: are X/Y/Z columns and the coordinate system guessed right?
   - a `.gpkg` exported from QGIS: does it import, with the right attributes?
   - `export.gpkg` opened in QGIS: do the points land in the right place (EPSG:31370)?

To start over, stop the server and delete the `data/` folder.

## API overview

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/projects` · POST `/api/projects` | List / create projects |
| PATCH · DELETE | `/api/projects/:projectId` | Rename / delete (with everything inside) |
| GET | `/api/projects/:projectId/tree` | Categories (nested), layers and models of a project |
| POST | `/api/projects/:projectId/categories` | Create a category (`parentId` for a sub-category) |
| PATCH · DELETE | `/api/categories/:categoryId` | Rename, move (`parentId`), delete |
| POST | `/api/imports` | Upload .xlsx/.gpkg (multipart field `file`) → preview |
| POST | `/api/imports/:importId/commit` | Import selected sheets/layers into a category |
| GET · PATCH · DELETE | `/api/layers/:layerId` | Layer details, rename/move, delete |
| POST | `/api/layers/:layerId/columns` · DELETE `.../columns/:name` | Add / remove an attribute column |
| GET · POST | `/api/layers/:layerId/points` | List / add points |
| PATCH · DELETE | `/api/points/:pointId` | Edit position (X/Y or lon/lat) and attributes / delete |
| POST | `/api/categories/:categoryId/models` | Upload a .glb model |
| GET · PATCH · DELETE | `/api/models/:modelId` | Model details, placement, delete |
| GET | `/api/models/:modelId/file` | The .glb file |
| GET | `/api/export?format=xlsx\|gpkg&crs=…&layerId\|categoryId\|projectId=…` | Download an export |
| GET | `/api/crs-presets` | Built-in coordinate systems |

## Known limits (version 0.1)

- Points only: GPKG lines and polygons are refused.
- Models: self-contained `.glb` only (no IFC, no external textures).
- Old `.xls` files must be re-saved as `.xlsx`.
- Dates are stored and exported as ISO text (`2026-03-02T00:00:00.000Z`).
- Exported text starting with `= + - @` gets a leading `'` so Excel cannot run
  it as a formula; re-importing the app's own export removes it.
- No user accounts yet: run it only on your own computer.
