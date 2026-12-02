# Embedded CompileDB — compile_commands.json Onboarding

Generates `compile_commands.json` for embedded projects that don't use CMake,
so [clangd](https://clangd.llvm.org/) gets real compile flags for goto-def,
hover, and diagnostics. First step of the *embedded-clangd* track.

## Supported project formats (#26)

| Format | How |
|---|---|
| Keil MDK `.uvprojx` | Parses every `<Target>` → per-target defines, include paths, C/C++ sources |
| IAR EWARM `.ewp` | Project-level `CCDefines`/`CCIncludePath` + `<file>` list; `$PROJ_DIR$` resolved |
| PlatformIO `platformio.ini` | Adopts `.pio/build/<env>/compile_commands.json` per `[env:*]` (run `pio run -t compiledb` first) |
| CMake / existing | Detects `build*/compile_commands.json` and adopts it; `Ensure CMake` runs `cmake -B build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON` |
| Eclipse CDT `.cproject` | STM32CubeIDE, e²studio (Renesas), STM32CubeMX-IDE, generic CDT — per-`<configuration>` GCC_SYMBOLS/GCC_INCLUDES + sourceEntries |
| GNU Make / CubeMX Makefile | `C_SOURCES`/`C_DEFS`/`C_INCLUDES` vars + `$(wildcard)` expansion |

## Multi-config switching (#27)

Projects with several targets/envs get one DB per config
(`compile_commands.<name>.json`) plus a root `compile_commands.json`
mirroring the active config — so goto-def follows the active `#if` tree.

- `CompileDB: Generate compile_commands.json` — detect, parse, write
- `CompileDB: Switch Active Configuration` — quick-pick (also on the status bar)
- Active config persists across reloads (`globalState`)

## More commands

- `CompileDB: Ensure CMake compile_commands.json` — configure with export flag
- `CompileDB: Write compile_flags.txt` — union of -D/-I flags for clangd
  (alternative to compile_commands.json for Make-style projects)

## Settings

- `compiledb.compiler` — compiler argv[0] written into entries (default `arm-none-eabi-gcc`)
- `compiledb.extraFlags` — extra flags for every entry (e.g. `--target=arm-arm-none-eabi` for clangd's `--query-driver` setups)

## Embedded lint ruleset (#28 MVP)

`CompileDB: Install Embedded .clang-tidy Ruleset` writes a curated
`.clang-tidy` (bugprone/clang-analyzer/misc/performance/portability).
Custom ISR/RTOS-aware clang-tidy checks are planned.

## Test

```
npm install
npm test
```
