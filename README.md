# Arduino Nano Web Flasher

Static, zero-dependency browser flasher for Arduino Nano (`ATmega328P`, New Bootloader / Optiboot at `115200` baud) using the Web Serial API. Old Bootloader (`57600` baud) is also selectable.

## Requirements

- Chrome or Edge on desktop (Web Serial API requires HTTPS or `localhost`).
- USB data cable connected to the Arduino Nano.
- On Windows, Nano clones using a `CH340` chip need the CH340 USB-serial driver installed.
- Close Arduino Serial Monitor or any other program holding the COM port.

## Adding Firmware

Drop compiled `.ino.hex` files into `firmware/`.

- Export from Arduino IDE via `Sketch → Export Compiled Binary`.
- Use the standard `.ino.hex` file, **not** `.with_bootloader.hex` (`*.with_bootloader.hex` files are ignored automatically).
- You do not need to edit any HTML or JavaScript to add or remove firmware files.

The page automatically discovers `.hex` files in `firmware/` using:
1. `./firmware/manifest.json` (served dynamically by `local-server.mjs`, or generated automatically on deploy by the included GitHub Actions workflow).
2. The GitHub repository Contents API when served from `*.github.io` without a manifest.
3. The local server's directory listing when run on `localhost`.

## Running Locally

Web Serial, ES modules, and folder discovery do not work when opening `index.html` directly via `file://`.

On Windows, double-click **`start-local.bat`** inside `web-flasher/`. It starts the local server and opens `http://localhost:8000` in your browser automatically.

Or run manually from inside `web-flasher/`:

```sh
node local-server.mjs
```

or:

```sh
python -m http.server 8000
```

Then open `http://localhost:8000` in Chrome or Edge.

## Hosting on GitHub Pages

1. Push the contents of `web-flasher/` to a GitHub repository (with `index.html` and `.github/` at the repo root).
2. In the repo, open **Settings → Pages**.
3. Under **Build and deployment → Source**, choose **GitHub Actions**.
4. Every push to `main` (including uploading a new `.hex` into `firmware/` via GitHub's web UI) regenerates `firmware/manifest.json` and redeploys the site automatically.

*(Branch-based GitHub Pages deployment also works because the site falls back to the GitHub API to list `firmware/*.hex`.)*
