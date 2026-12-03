# Swarf Dial link
USB serial (the ESP32-S3's own USB, Espressif VID 0x303A), 115200 baud, one JSON object per line.
Swarf's side is `web/kiri/swarf-dial.js`. The dial talks to Swarf, never to a machine.
The browser twin, `web/kiri/swarf-dial-virtual.js` (open Swarf with `?dial=virtual`), speaks the same lines and
draws the same faces; keep it in step with `swarf_dial/swarf_dial.ino`.

## dial → swarf
| line | meaning |
|---|---|
| `{"k":"hello","dev":"swarf-dial","fw":"sk00000-021"}` | the answer to `{"t":"hi"}`, and before the first status |
| `{"k":"ping"}` | every 500 ms; after 1.5 s of silence Swarf lets go of the dial and stops a jog or touch off the dial started (never a job) |
| `{"k":"jog","a":"x","i":1,"n":1}` | one detent: axis, index into `steps` (X/Y) or `stepsz` (Z), +1/-1. Swarf drops it while a step still moves or is being handed to the machine. It refuses an X/Y step over 10 mm (0.5 in) with Z under 10 mm above its zero, and a Z step that ends below the zero (fine steps at most 1 mm under) |
| `{"k":"zero","a":"z"}` | a 1.3 s hold (not within 1 s of a jog or a move: then a press is a stop): control's own zero for that axis. The dial flashes only once Swarf's status says the undo is open |
| `{"k":"undo"}` | a second hold (0.6 s) within 4 s of a zero: the axis goes back to where it read before. Refused if the machine moved since |
| `{"k":"seen"}` | a press or turn on "Z zero set" / "Z not set": Swarf clears the result (a failure stays until then) |
| `{"k":"plate"}` | the last "yes" of the plate's three questions (each on screen 0.7 s before a press counts): control's Z plate touch off, with the plate card's own checks |
| `{"k":"stop"}` | a press while anything moves or within 1 s of a jog, or a tap on STOP (sent 150 ms after the touch unless the switch closed): Swarf's stop (Space/Esc) |
| `{"k":"pause"}` | a press while a job runs: what Swarf's keys do |
| `{"k":"resume"}` | a 2 s hold while paused: the laptop's resume button (the router comes on). A refusal comes back as `why` |
| `{"k":"feed","n":1}` | a detent while a job runs: feed override ±5 % (an air cut: its speed); 100 is a rest of 0.6 s |
| `{"k":"path"}` | send the job's path again |
| `{"k":"tr",...}` `{"k":"enc",...}` | diagnostics (a touch's start, end and verdict; the ring's edges): Swarf ignores them |

## swarf → dial
- `{"t":"hi"}` when the port opens. It is sent again, at most every 0.5 s, whenever a line arrives from a dial Swarf isn't hearing as live (after a stall on the laptop). The dial answers hello and is live again without a re-plug.
- The status, 5 to 10 times a second and on every change, only while the dial is live. Silence means the dial shows "no link".
  - It looks like `{"t":"s","st":"idle|moving|running|paused|off","m":"ShopBot|MR-1|sim","u":"in|mm","x":"1.250","y":..,"z":..,`
    `"zx":1,"zy":1,"zz":0,"steps":["0.01","0.1","1","10","50","100","250"],"stepsz":["0.01","0.1","1","10","25"],"sd":4,"sdz":2,`
    `"skin":"swarf|glass|classic","why":"a refusal","wid":12,"undo":"z","plate":1,"ptr":"150 mm","pl":"|touching|done|fail","pw":"why it failed",`
    `"ov":100,"ovk":"feed|air","pid":7,"pr":0..1000,"px":0..255,"py":0..255,"tl":"7 min","te":"2:13 PM"}`
  - `tl`/`te` only while a job runs: the time left at the speed it runs now, and the clock it ends at. The running face shows them big, with the progress on the rim.
  - Positions are work positions in Swarf's units (3 places in inches).
  - `sd`/`sdz` are the default step indexes. The dial starts on them, takes them again when the units change, and falls back to them after a minute idle or a run.
  - A `why` shows for 4 s, and again on each new `wid`.
- The path, once per job (and on `{"k":"path"}`): `{"t":"p","id":7,"pts":[x,y,x,y,...]}`. It holds at most 240 points of the job's cutting moves in XY, scaled to 0..255 in their own box with the aspect kept.

## Jog speed
Before every dial jog Swarf applies the laptop's jog speed row, and never goes above 2500 mm/min from the dial.

## Screenshot (for tests)
A raw byte `S` at the start of a line (not JSON) makes the dial send `SHOT 360 360\n`, then its frame as 360 × 360 × 2 bytes of RGB565.
