# ATEM USB Helper — Release Artifacts

CI runners have no ATEM SDK, so release builds consume prebuilt helper
binaries as pinned release assets (same flow as the DeckLink helper).
Local `dist:*` runs build from source instead when the ATEM software is
installed; no SDK files are ever committed or shipped.

Compatibility rule: ship TypeScript support first, helper asset second. The
bridge treats helpers without `protocol_version` in the `ready` event as v1:
no heartbeat pings and legacy fire-and-forget `macro_run`. Once the v2 helper
asset is released, the bridge enables heartbeat and macro ack/nack by feature
detection.

## 1. Build the artifacts (once per helper change)

macOS (both architectures; requires the ATEM software or ATEM_SDK_ROOT):

```bash
npm run prepare:atem-usb-helper-release   # on an arm64 machine
ATEM_HELPER_ARCH=x86_64 npm run prepare:atem-usb-helper-release   # x64 cross-build on the same machine
```

Windows (x64 Native Tools shell; no ATEM SDK required):

```powershell
cd apps\bridge\native\atem-usb-helper
.\build.ps1
Get-FileHash .\atem-usb-helper.exe -Algorithm SHA256
```

The manual `ATEM USB Helper Windows` workflow builds the same artifact on
`windows-2022` with MSVC x64 and uploads `atem-usb-helper.exe` plus its SHA256.

By default, `build.ps1` uses `src\bmd_switcher_interop_win.h` instead of a
vendor SDK. It embeds all supported Discovery generations:

| ATEM SDK | Discovery IID | Discovery CLSID | IBMDSwitcher slots |
|---|---|---|---:|
| 9.7 | `83C30ED4-4314-4C81-B1E3-23C518D6D8BD` | `B8C0BA7E-BDED-4B73-96A8-266AF1BC2D7A` | 44 |
| 10.0 | `1EEE089A-5422-4A76-B068-F6EDCFBD3AC0` | `8A13D4FA-4801-48E3-BF68-442D63E34500` | 45 |
| 10.4 | `28449053-AC7A-49EB-ACD2-D1E0C57DC627` | `A9CDC765-3787-409D-A1E5-29F4F034A599` | 51 |

After compiling, the script scans the built exe for the little-endian byte
patterns of all Discovery CLSIDs and Discovery IIDs. The build fails if
any required GUID bytes are missing.

For local provenance stamping from an installed SDK, run `.\build.ps1 -UseSdkIdl`.
That mode resolves the Windows SDK in this order:

1. `ATEM_SDK_ROOT`
2. `C:\Program Files (x86)\Blackmagic Design\ATEM Switchers\Developer SDK\Windows`
3. `C:\Program Files (x86)\Blackmagic Design\Blackmagic ATEM Switchers\Developer SDK\Windows`

It prints the resolved `BMDSwitcherAPI.idl` path, the first 12 hex chars of
its SHA256, and the extracted `CBMDSwitcherDiscovery` CLSID before compiling.

To add support for a future ATEM SDK generation:

1. Extract the Discovery IID, Discovery coclass CLSID, and exact
   `IBMDSwitcher` method list from the new vendor IDL.
2. Count the 1-based method slots and record the positions of
   `GetProductName`, `AddCallback`, and `RemoveCallback`.
3. Add a new `IBMDSwitcher_v...` struct in
   `src\bmd_switcher_interop_win.h` with the literal method order from the IDL.
4. Extend the `SwitcherHandle` dispatch and newest-first `CoCreateInstance`
   table in `src\atem-usb-helper.cpp`.
5. Add the new Discovery IID and CLSID to `build.ps1`'s embedded-GUID
   self-check and update this supported-generations table.

The shipped Windows asset must be rebuilt whenever Blackmagic changes SDK GUIDs
in a major version and the interop header must be updated in the same change.
On 24.08.2026 a prebuilt exe was found to report
`atem_software_not_installed` on machines with ATEM Switchers 9.7/10.0
installed because it embedded neither the 9.7 nor 10.0 Discovery GUIDs.

## 2. Upload

Upload `atem-usb-helper-arm64`, `atem-usb-helper-x64` and
`atem-usb-helper.exe` as assets to the private assets release (same place
as the DeckLink helper artifacts).

## 3. Configure the repo secrets

| Secret | Value |
|---|---|
| `ATEM_USB_HELPER_URL_ARM64` / `ATEM_USB_HELPER_SHA256_ARM64` | asset URL + SHA256 |
| `ATEM_USB_HELPER_URL_X64` / `ATEM_USB_HELPER_SHA256_X64` | asset URL + SHA256 |
| `ATEM_USB_HELPER_URL_WIN` / `ATEM_USB_HELPER_SHA256_WIN` | asset URL + SHA256 |

The workflows set `SKIP_ATEM_USB_HELPER_BUILD=1` and download instead;
`scripts/download-atem-usb-helper.sh` verifies the SHA256 before install,
and `scripts/verify-release-artifacts.sh` requires the binary in the
packaged output.

## 4. Protocol v2 release checklist

1. Build macOS arm64 with `npm run prepare:atem-usb-helper-release`; x64 is only
   needed for local `dist:mac:x64` builds: use an x64 machine or cross-build on
   Apple Silicon with `ATEM_HELPER_ARCH=x86_64`.
2. Run the `ATEM USB Helper Windows` workflow manually and download
   `atem-usb-helper-win-x64`.
3. Confirm `--probe` emits `"protocol_version":2` for every asset.
4. Upload assets to the private assets release and update
   `ATEM_USB_HELPER_URL_*` / `ATEM_USB_HELPER_SHA256_*`.
5. Cut the RC and verify the bridge log contains `[AtemUsb] Helper protocol v2`.

## Asset location (as of 2026-09-24)

The assets currently pinned in the secrets live in the `helper-assets-20260924`
release of the bridge repository (`pivotrecruiting/broadify-bridge`) because the
helper asset repository is not writable for the CI account. That release is
deliberately not marked "Latest" and carries no `v*` tag, so neither the app
updater nor the release workflow reacts to it.
