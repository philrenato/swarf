# Swarf Dial link
USB serial (the ESP32-S3's own USB, Espressif VID 0x303A), 115200 baud, one JSON object per line.
Swarf's side is `web/kiri/swarf-dial.js`. The dial talks to Swarf, never to a machine.
The browser twin, `web/kiri/swarf-dial-virtual.js` (open Swarf with `?dial=virtual`), speaks the same lines and
draws the same faces; keep it in step with `swarf_dial/swarf_dial.ino`.

## dial → swarf
| line | meaning |
|---|---|
| `{"k":"hello","dev":"swarf-dial","fw":"sk00000-022"}` | the answer to `{"t":"hi"}`, and before the first status |
| `{"k":"ping"}` | every 500 ms; after 1.5 s of silence Swarf lets go of the dial and stops a jog or touch off the dial started (never a job) |
| `{"k":"jog","a":"x","i":1,"n":3}` | `n` clicks read at once (signed, never 0): axis, `i` = the gear, an index into `steps` (X/Y) or `stepsz` (Z). Every click is sent, none held back; Swarf banks them (see Jog) |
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
    `"zx":1,"zy":1,"zz":0,"steps":["0.01","0.1","1","slow","med","fast"],"stepsz":["0.01","0.1","1","slow","fast"],"sd":3,"sdz":3,`
    `"skin":"swarf|glass|classic","why":"a refusal","wid":12,"undo":"z","plate":1,"ptr":"150 mm","pl":"|touching|done|fail","pw":"why it failed",`
    `"ov":100,"ovk":"feed|air","pid":7,"pr":0..1000,"px":0..255,"py":0..255,"tl":"7 min","te":"2:13 PM",`
    `"dn":["table","router","bit"],"dl":["wall","shop","down"],"dr":["storage","wall","up"]}`
  - `dn`/`dl`/`dr`, per axis X, Y, Z: what moves, and the words for the ring turned left (counter-clockwise) and right (clockwise), at most 10 characters each. The jog face draws an arrow on each side of the 12 o'clock index with the destination words, and the subject (`dn`) once between them. An empty word, or no field (an older Swarf), draws no arrow on that side. MR-1's orientation is unknown, so it sends `""` for `dn` and `X-`/`Y-`, `X+`/`Y+` for the turns.
  - `tl`/`te` only while a job runs: the time left at the speed it runs now, and the clock it ends at. The running face shows them big, with the progress on the rim.
  - Positions are work positions in Swarf's units (3 places in inches).
  - `steps`/`stepsz` are the gear names to show: a size (the units follow it) or a word (nothing follows). In inches the sizes are `0.001`, `0.01`, `0.05`.
  - `sd`/`sdz` are the default gear indexes (slow, in X/Y and in Z). The dial starts on them, takes them again when the units change, and falls back to them after a minute idle or a run.
  - A `why` shows for 4 s, and again on each new `wid`.
- The path, once per job (and on `{"k":"path"}`): `{"t":"p","id":7,"pts":[x,y,x,y,...]}`. It holds at most 240 points of the job's cutting moves in XY, scaled to 0..255 in their own box with the aspect kept.

## Jog: gears and the bank
A gear is a step size and a speed. Fine gears move exactly one step a click; slow, med and fast keep moving while you turn.

| gear | per click | speed (mm/min) |
|---|---|---|
| X/Y mm | 0.01, 0.1, 1 mm | 250, 250, 600 |
| X/Y in | 0.001, 0.01, 0.05 in | 250, 250, 600 |
| X/Y slow, med, fast | 0.35 s of travel (3.5, 12.25, 14.6 mm) | 600, 2100, 2500 |
| Z mm | 0.01, 0.1, 1 mm | 150, 150, 300 |
| Z in | 0.001, 0.01, 0.05 in | 150, 150, 300 |
| Z slow, fast | 0.35 s of travel (1.75, 5.25 mm) | 300, 900 |

Never above 2500 mm/min from the dial, nor above the laptop's jog speed row.

The bank, like an industrial handwheel: every click adds its travel to a lease, the distance the machine may go ahead
(`m.jogLease(axis, dir, mm/s, endWork)`: one lease jog on all three drivers; a further end extends it, a nearer one is ignored).
- The lease ends no further than 0.8 s of travel ahead of the bit for slow/med/fast (it rides through a ~0.65 s re-grip and
  stops soon after the hand does); fine gears may bank up to 20 clicks ahead. Clicks past that are dropped.
- The machine runs at the gear's speed while lease remains and comes to rest at its end with its normal ramp (not the stop ramp).
- A click the other way is Swarf's stop and empties the bank; more clicks that way for 250 ms are ignored, then it jogs the other way.
  A changed axis or gear, a press, a silent link or an unplugged dial is a stop too.
- The jog ends once the lease is used up and the machine rests.
- Z never leases below its zero (fine gears at most 1 mm under). With Z zeroed and under 10 mm above it, X/Y med and fast are
  refused ("raise Z first"); slow and fine are allowed. The driver's own travel clamps apply to the lease end.
- No jog while a program runs or is paused, while the laptop holds a continuous jog, or while homing.

## Screenshot (for tests)
A raw byte `S` at the start of a line (not JSON) makes the dial send `SHOT 360 360\n`, then its frame as 360 × 360 × 2 bytes of RGB565.
