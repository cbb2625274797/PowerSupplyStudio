# Power Supply Studio · Electron

Windows-focused desktop client built with Electron, React, TypeScript and electron-vite. The project is intentionally isolated under `electron/`; it keeps the .NET/WPF host as the owner of BLE and DP200 operations.

## Development and packaging

Run these commands from this directory after dependencies have been installed:

```powershell
npm install
npm run dev
npm run typecheck
npm run build
dotnet publish ..\PowerSupplyStudio.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=false -p:IncludeNativeLibrariesForSelfExtract=false -o ..\bin\Release\publish
npm run package:win:dir
npm run package:win
```

`npm run dev` starts the local Vite renderer and Electron main process. `npm run build` writes Electron outputs to `out/`; `npm run package:win:dir` creates an unpacked Windows directory under `release/win-unpacked/`; `npm run package:win` produces an NSIS installer under `release/`. Publish the backend before either package command: the self-contained `win-x64` output is copied into `resources/backend`, so the target computer does not need the .NET runtime installed. Keep the publish directory out of source control; never commit a runtime bootstrap token.

## Host bridge and safety

- `window.pss` is a typed, allow-listed IPC surface declared in `src/shared/pss.ts` and exposed by `preload.ts`. Renderer code receives neither Node APIs nor endpoint/token values.
- In development, the default start is disconnected and does not spawn a backend. Missing telemetry, settings, logs, trigger data and workflows remain empty or `--`; action IPC replies explicitly that no device command was sent. Packaged builds automatically start their bundled backend host.
- The Dashboard's **Start preview** switch creates clearly labelled renderer-local simulated data. Preview controls only change local presentation state and never call the device bridge.
- An opt-in `--electron-host` argument asks the main process to launch the WPF executable. Packaged builds request the bundled host automatically; development can set `PSS_BACKEND_EXE` or pass `--electron-host`. The executable is resolved from `PSS_BACKEND_EXE`, or from packaged `resources/backend/PowerSupplyStudio.exe`. The child is started with `--electron-host`, piped stdio and `windowsHide: true`. `--no-hardware` is passed through when explicitly supplied to Electron; the backend also rejects BLE scan/connect/disconnect requests with `hardware_disabled` while this mode is active.
- Main parses only the `PSS_ELECTRON_BOOTSTRAP ` stdout line (`{ endpoint, token }`). The token stays in main-process memory and is never logged or exposed to the renderer. The main process then uses a strict loopback HTTP adapter with a fresh `Idempotency-Key` for every mutation and requires `outcome: confirmed`; it never retries an uncertain write. On shutdown, main writes a newline to child stdin and closes it, then waits for host cleanup (with a bounded fallback).
- Packaged renderer content loads through the local `pss://app/` protocol with a restrictive CSP (no inline scripts or external connections). Development serves Vite only on loopback and adds a development-only inline React HMR preamble plus the local WebSocket origin; production does not relax those CSP directives. `contextIsolation`, `sandbox`, `webSecurity` are enabled; `nodeIntegration` and remote windows are disabled.

## Main files

- `main.ts` — secure BrowserWindow, local protocol, allow-listed IPC and opt-in host lifecycle.
- `preload.ts` — typed `window.pss` API with no raw IPC exposure.
- `src/shared/pss.ts` — shared data contracts, action union and IPC channels.
- `renderer/src/App.tsx` — six-page application shell, polling, host state and local preview.
- `renderer/src/pages/` — high-fidelity Dashboard and Scope / Trigger / Automation / Device / System layouts.
