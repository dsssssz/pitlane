#!/usr/bin/env bash
# Собирает диагностику UART и склеивает один .bin для ESP Web Tools (offset 0).
set -euo pipefail
cd "$(dirname "$0")"
pio run
PIO_PY="${PIO_PY:-$(dirname "$(command -v pio)")/python}"; [ -x "$PIO_PY" ] || PIO_PY=python3
ESPTOOL="$HOME/.platformio/packages/tool-esptoolpy/esptool.py"
BOOTAPP="$HOME/.platformio/packages/framework-arduinoespressif32/tools/partitions/boot_app0.bin"
b=.pio/build/esp32c3diag
"$PIO_PY" "$ESPTOOL" --chip esp32c3 merge_bin -o ../web-flash/pitlane-gps-diag-uart.bin \
  --flash_mode dio --flash_size keep \
  0x0 "$b/bootloader.bin" 0x8000 "$b/partitions.bin" 0xe000 "$BOOTAPP" 0x10000 "$b/firmware.bin"
ls -la ../web-flash/pitlane-gps-diag-uart.bin
