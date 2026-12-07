# Swarf Dial (still being tested)
A small USB jog dial for Swarf's control. Turn it to jog (0.01, 0.1 and 1 move one exact step a click; slow, med and fast keep moving while you turn and stop when you stop; a click back stops), hold to zero, run the Z plate, and pause or stop a job,
from beside the bit with the laptop turned away. In Swarf: control, then **connect dial** (Chrome or Edge).
Help in Swarf: search "swarf dial".

The dial talks only to Swarf, never to the machine. Every move goes through Swarf's own jog, zero, plate and stop,
with Swarf's checks. The e-stop stays the e-stop.

## Hardware
Elecrow **CrowPanel 1.46" HMI ESP32 Rotary Display** (ESP32-S3R8, 16 MB flash, 8 MB PSRAM). It has a 360 × 360 round IPS
touchscreen, a turning ring with detents, a press on the whole face, and 8 RGB LEDs. It needs no soldering: one
USB-C cable to the computer running Swarf.

## Build
- **Board package:** Arduino IDE or arduino-cli, with the Espressif ESP32 core 3.x.
- **Board:** ESP32S3 Dev Module, with PSRAM: OPI PSRAM, Flash size: 16 MB, Partition scheme: 3MB APP with 9.9MB FATFS (app3M_fat9M_16MB),
  USB mode: USB-OTG (TinyUSB), and USB CDC on boot: disabled (the sketch starts its own port, named "Swarf Dial").
  - The FQBN: `esp32:esp32:esp32s3:PSRAM=opi,FlashSize=16M,PartitionScheme=app3M_fat9M_16MB,CDCOnBoot=default,USBMode=default,UploadMode=cdc`
- **Libraries.** None of these are included here; install them yourself.
  - **LovyanGFX.** This panel needs the copy that ships in Elecrow's repo for the board:
    https://github.com/Elecrow-RD/CrowPanel-1.46inch-HMI-ESP32-Rotary-Display (under
    `example/V1.0/Arduino/RotaryScreen_1_46_Code_Core3_LVGL9/libraries/LovyanGFX`). It carries this panel's start-up
    commands. Upstream LovyanGFX (1.3.1) does not start this panel. LovyanGFX itself is FreeBSD-licensed (lovyan03);
    Elecrow's repo states no licence of its own, so its copy is not included here.
  - **cst816t** (the touch chip), by koendv, public domain: https://github.com/koendv/cst816t
  - **Adafruit NeoPixel** (the LEDs), LGPL-3.0: https://github.com/adafruit/Adafruit_NeoPixel
- **Flash:**
  `arduino-cli compile --fqbn <FQBN> swarf_dial` then `arduino-cli upload -p <port> --fqbn <FQBN> swarf_dial`.
  The dial shows "SwarfDial", then `plug in > launch swarf > open control > click dial`.

## Files
- `swarf_dial/swarf_dial.ino`: the firmware, with the faces, input rules, link and LEDs. Pins are from Elecrow's schematic.
- `PROTOCOL.md`: the JSON lines between the dial and Swarf.
- In Swarf: `web/kiri/swarf-dial.js` (the link) and `web/kiri/swarf-dial-virtual.js` (the same dial in the page,
  `?dial=virtual`, used for tests and for trying the faces without the hardware).

## Licence
The firmware and these notes are part of Swarf (see `license.md` at the top of this repo). The libraries above
keep their own licences.

If a flash ever leaves the dial with no USB port: hold BOOT on the back while plugging it in, then flash again.
