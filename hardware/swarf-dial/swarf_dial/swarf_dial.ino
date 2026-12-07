// Swarf Dial: a jog dial for Swarf's control, on the Elecrow CrowPanel 1.46" rotary display (ESP32-S3, 360x360
// round IPS, a turning ring, a press on the whole face, 8 RGB LEDs behind it). It talks to Swarf over its own USB,
// one JSON object per line (PROTOCOL.md), never to the machine: Swarf's driver makes every move, keeps the limits
// and the stops. Still being tested.
//
// Made to be used at the machine with the laptop turned away: everything it needs is said on the dial.
//   turn              arrows either side of the top mark say which way each turn moves (words from Swarf, per axis)
//   turn              a gear per step button: 0.01 / 0.1 / 1 = exact steps, one per click, none lost; slow / med / fast = keep
//                     turning and it keeps moving, it stops when the turning stops (Swarf banks the clicks); a click back = stop
//   press             next axis           swipe left / right   next / previous axis        tap X Y Z   that axis
//   tap the gear      gear mode: the ring picks the gear (never moves the machine); a press or a tap = done
//   hold 1.3 s        zero this axis (the rim and LEDs fill); a second hold within 4 s puts it back
//   within 1 s of a jog or while anything moves, a press is a stop and nothing else
//   on Z, tap "Z plate": three questions, a press each; turn = back; the last press touches off
//   a job running: its path and progress; turn = feed +/-5 % (rests at 100); press = pause; tap STOP = stop
//   paused: hold 2 s = resume (the router comes on); tap STOP = stop
//   not linked: hold 3 s = screen and LEDs off (15 min untouched too); a turn, a press or Swarf wakes it
// A touch never moves the machine. The dial's stop is Swarf's stop; the e-stop is the e-stop.
// The look follows Swarf's skin (swarf / glass / classic), sent with every status line.
//
// Build: Arduino ESP32 core 3.x, board "ESP32S3 Dev Module", PSRAM OPI, flash 16 MB, USB CDC on boot.
// Libraries: LovyanGFX (this panel needs the copy in Elecrow's CrowPanel 1.46 repo; see README.md), cst816t,
// Adafruit NeoPixel. Pins are from Elecrow's schematic for the board.
#include <LovyanGFX.hpp>
#include <Wire.h>
#include <cst816t.h>
#include <Adafruit_NeoPixel.h>
#include <Preferences.h>
#include "USB.h"
// USB mode USB-OTG (TinyUSB), CDC on boot off: the sketch starts its own serial port after naming the device, so the
// browser's port picker says "Swarf Dial" (the chip's built-in port can only say "USB JTAG/serial debug unit").
static USBCDC DialSerial;
#define Serial DialSerial

#define FW "sk00000-025"

static constexpr int PIN_RAIL1 = 1, PIN_RAIL2 = 2, PIN_POWER_LED = 40, PIN_BL = 46;
static constexpr int PIN_ENC_A = 45, PIN_ENC_B = 42, PIN_ENC_SW = 41;
static constexpr int PIN_RING = 48, RING_N = 8, PIN_RING_POWER = 17;   // the ring has its own power switch (Elecrow's schematic)
static constexpr int TP_SDA = 6, TP_SCL = 7, TP_RST = 13, TP_IRQ = 5;

class Panel146 : public lgfx::LGFX_Device {
  lgfx::Panel_ST77961 panel;
  lgfx::Bus_SPI bus;
 public:
  Panel146() {
    auto b = bus.config();
    b.spi_host = SPI2_HOST; b.freq_write = 80000000; b.freq_read = 20000000;
    b.spi_3wire = true; b.pin_sclk = 10; b.pin_mosi = 11; b.pin_miso = -1; b.pin_dc = 3;
    bus.config(b); panel.setBus(&bus);
    auto p = panel.config();
    p.pin_cs = 9; p.pin_rst = 14;
    p.memory_width = p.panel_width = 360; p.memory_height = p.panel_height = 360;
    p.invert = false; p.rgb_order = true; p.readable = false;
    panel.config(p); setPanel(&panel);
  }
};
static Panel146 lcd;
static LGFX_Sprite fb(&lcd);
static cst816t touch(Wire, TP_RST, TP_IRQ);
static Adafruit_NeoPixel ring(RING_N, PIN_RING, NEO_GRB + NEO_KHZ800);
static Preferences prefs;

// ---------- themes: Swarf's three skins ----------
struct Theme {
  uint32_t bg, pane, line, tick, ink, ink2, accent, stop, onAccent, warn, ok, x, y, z, hi, lo; bool bevel;
};
static const Theme THEMES[3] = {
  // swarf: the red-sky mill, hot red on warm black
  {0x0A0808UL, 0x16110FUL, 0x3A1E18UL, 0x7A5A50UL, 0xE8E2D6UL, 0x8A857CUL, 0xD02020UL, 0xD02020UL, 0xFFFFFFUL, 0xE0A040UL, 0x3FBF6AUL,
   0xFF4FA8UL, 0x5CDC48UL, 0x2CCFE8UL, 0x000000UL, 0x000000UL, false},
  // glass: wet plastic, frosted panes, graphite ink
  {0xF1F1F2UL, 0xFAFAFAUL, 0xD3D4D5UL, 0xB1B2B4UL, 0x212223UL, 0x57585AUL, 0x3E4146UL, 0xC22A1DUL, 0xFFFFFFUL, 0x805A1EUL, 0x2E7D4FUL,
   0xE0479AUL, 0x3C9230UL, 0x0E8AAEUL, 0xFFFFFFUL, 0xB1B2B4UL, false},
  // classic: Windows 95 silver bevels, navy title, the BeOS yellow tab
  {0xC0C0C0UL, 0xDFDFDFUL, 0x808080UL, 0x707070UL, 0x000000UL, 0x404040UL, 0x000080UL, 0xC00000UL, 0xFFFFFFUL, 0x7A4E00UL, 0x008000UL,
   0xB0186EUL, 0x1F7A12UL, 0x005F86UL, 0xFFFFFFUL, 0x404040UL, true},
};
static int themeIdx = 1;   // wet plastic is Swarf's default
static const Theme& T() { return THEMES[themeIdx]; }
static uint32_t axisCol(int a) { return a == 0 ? T().x : a == 1 ? T().y : T().z; }
static uint32_t mix(uint32_t a, uint32_t b, float k) {
  k = constrain(k, 0.0f, 1.0f);
  int r = ((a >> 16) & 255) * (1 - k) + ((b >> 16) & 255) * k;
  int g = ((a >> 8) & 255) * (1 - k) + ((b >> 8) & 255) * k;
  int bl = (a & 255) * (1 - k) + (b & 255) * k;
  return ((uint32_t)r << 16) | ((uint32_t)g << 8) | (uint32_t)bl;
}
static uint16_t c565(uint32_t c) { return lgfx::color565((c >> 16) & 255, (c >> 8) & 255, c & 255); }

// ---------- link state (what Swarf last said) ----------
static char sTl[16] = "", sTe[12] = "";   // the job's time left and the clock it ends at, from Swarf
static char sState[12] = "off", sMachine[12] = "", sUnits[4] = "in", sWhy[48] = "", sPl[12] = "", sPw[48] = "", sPtr[12] = "2 in", sOvk[6] = "feed";
// what each turn does, per axis X Y Z (dn: what moves, dl: turned left, dr: turned right); empty = no arrow on that side
static char sDn[3][12], sDl[3][12], sDr[3][12];
static char sPos[3][16] = {"0.0000", "0.0000", "0.0000"};
// the step lists, from Swarf (X/Y and Z apart); these are only the defaults until the first status
static char sSteps[8][10] = {"0.01", "0.1", "1", "slow", "med", "fast"}, sStepsZ[8][10] = {"0.01", "0.1", "1", "slow", "fast"};
static int nS = 6, nSZ = 5;
// the gear it starts on and falls back to (after a minute idle or a run): Swarf says which (med in X/Y, 1 mm in Z)
static int defS = 3, defSZ = 3;
static bool zeroed[3] = {false, false, false}, hasPlate = false, plDoneSeen = false, plFailSeen = false;
static int ov = 100, pr = 0, pid = 0, pathId = 0, px = -1, py = -1, wid = 0;
static uint8_t path[480]; static int pathN = 0;   // the job's cut path, x,y pairs 0..255
static uint32_t heardMs = 0, whyMs = 0;
static bool linked(uint32_t ms) { return heardMs && ms - heardMs < 1500; }

// ---------- local choices ----------
static int axis = 0;
// the step, kept per axis family: Z never inherits an X/Y step (from 50 mm on X, Z would land on its largest)
static int stepI[2] = {3, 3};
#define stepIdx (stepI[axis == 2 ? 1 : 0])
static uint32_t stopUntil = 0;      // a press within this window after a jog (or while moving) is a stop, nothing else
static uint32_t zeroPendMs = 0;     // a zero sent, waiting for Swarf to say it took
static uint32_t stopArmMs = 0;     // a touch on STOP, waiting 150 ms to see it isn't the start of a press
static uint32_t pressHeld = 0;      // a short press made while a finger was still on the glass
static bool stepMode = false;   // the step button was tapped: the ring sizes the step, a press goes back to jogging
static int tickTurn = 0;            // the rim ticks move one tick per click
static float zeroHold = 0, undoHold = 0;
static uint32_t zeroSentMs = 0, undoUntil = 0, flashMs = 0, lastClickMs = 0, qMs = 0, jogMuteUntil = 0, swSeenMs = 0, zeroFlashMs = 0;
static int flashDir = 0, q = -1;    // q: which plate question is up, -1 none
static bool lostRun = false, wasLive = false, asleep = false;
static float offHold = 0;
static uint32_t lastInputMs = 0;
static const uint32_t SLEEP_MS = 15UL * 60 * 1000;   // unlinked and untouched this long: the screen goes off
static int maxStep() { return (axis == 2 ? nSZ : nS) - 1; }
static bool isNum(const char* s) { return s[0] >= '0' && s[0] <= '9'; }   // a gear is a size (0.01) or a word (slow): units follow only a size
static const char* stepStr(int i) { return axis == 2 ? sStepsZ[constrain(i, 0, nSZ - 1)] : sSteps[constrain(i, 0, nS - 1)]; }
static float resumeHold = 0;
static int stopY = -1;            // where STOP is drawn on this face (-1: none): a touch there stops
static bool plateDrawn = false;   // the Z plate button is on the glass now (a tap only where it is drawn)
static const int NQ = 3;
static const uint32_t Q_MS = 20000, MUTE_MS = 700;
static const char* Q1[NQ] = {"Bit over the board?", "Clip on the bit?", "Plate under the bit?"};
static const char* Q2[NQ] = {"at most @ above", "wire clear of the bit", "flat on the board"};
static const char* Q3[NQ] = {"", "", "Hands clear"};   // the safety line, in full ink

// ---------- tiny JSON reader for Swarf's lines ----------
static bool jStr(const char* s, const char* key, char* out, int n) {
  char pat[16]; snprintf(pat, sizeof pat, "\"%s\":", key);
  const char* p = strstr(s, pat); if (!p) return false;
  p += strlen(pat);
  if (*p == '"') { p++; int i = 0; while (*p && *p != '"' && i < n - 1) out[i++] = *p++; out[i] = 0; return true; }
  int i = 0; while (*p && *p != ',' && *p != '}' && i < n - 1) out[i++] = *p++; out[i] = 0; return true;
}
static int jInt(const char* s, const char* key, int dflt) { char v[16]; return jStr(s, key, v, sizeof v) ? atoi(v) : dflt; }
static int jList(const char* s, const char* key, char (*out)[10]) {
  char pat[16]; snprintf(pat, sizeof pat, "\"%s\":[", key);
  const char* p = strstr(s, pat); if (!p) return 0;
  p += strlen(pat); int k = 0;
  while (k < 8 && *p && *p != ']') {
    while (*p == '"' || *p == ',' || *p == ' ') p++;
    if (*p == ']') break;
    int i = 0; while (*p && *p != '"' && *p != ',' && *p != ']' && i < 9) out[k][i++] = *p++;
    out[k][i] = 0; if (*p == '"') p++; k++;
  }
  return k;
}
// a list of up to three short words (words up to 10 characters: jList cuts at 9); none sent = all empty
static void jWords(const char* s, const char* key, char (*out)[12]) {
  for (int k = 0; k < 3; k++) out[k][0] = 0;
  char pat[16]; snprintf(pat, sizeof pat, "\"%s\":[", key);
  const char* p = strstr(s, pat); if (!p) return;
  p += strlen(pat);
  for (int k = 0; k < 3 && *p && *p != ']'; k++) {
    while (*p == ',' || *p == ' ') p++;
    if (*p != '"') break;
    p++; int i = 0; while (*p && *p != '"' && i < 10) out[k][i++] = *p++;
    out[k][i] = 0; while (*p && *p != '"') p++;
    if (*p == '"') p++;
  }
}
static void jSteps(const char* s) {
  int n = jList(s, "steps", sSteps); if (n) nS = n;
  int z = jList(s, "stepsz", sStepsZ); if (z) nSZ = z; else if (n) nSZ = max(1, nS - 1);
  // the defaults: taken on the first status and whenever the units change (an index means another size then)
  static char lastU[4] = "";
  defS = constrain(jInt(s, "sd", defS), 0, nS - 1); defSZ = constrain(jInt(s, "sdz", defSZ), 0, nSZ - 1);
  if (strcmp(lastU, sUnits)) { strcpy(lastU, sUnits); stepI[0] = defS; stepI[1] = defSZ; }
}
static void hello() { Serial.printf("{\"k\":\"hello\",\"dev\":\"swarf-dial\",\"fw\":\"%s\"}\n", FW); }
static void onLine(const char* s, uint32_t ms) {
  char tt[4] = "";
  if (!jStr(s, "t", tt, sizeof tt)) return;
  if (!strcmp(tt, "hi")) { hello(); return; }
  if (!strcmp(tt, "p")) {                                   // the path: {"t":"p","id":n,"pts":[x,y,...]}
    const char* p = strstr(s, "\"pts\":["); if (!p) return;
    p += 7; pathN = 0;
    while (*p && *p != ']' && pathN < (int)sizeof path) { path[pathN++] = (uint8_t)constrain(atoi(p), 0, 255); while (*p && *p != ',' && *p != ']') p++; if (*p == ',') p++; }
    pathN &= ~1; pathId = jInt(s, "id", 0);
    return;
  }
  if (strcmp(tt, "s")) return;
  if (!heardMs) hello();
  heardMs = ms;
  jStr(s, "st", sState, sizeof sState); jStr(s, "m", sMachine, sizeof sMachine); jStr(s, "u", sUnits, sizeof sUnits);
  jStr(s, "x", sPos[0], 16); jStr(s, "y", sPos[1], 16); jStr(s, "z", sPos[2], 16);
  char v[48];
  zeroed[0] = jInt(s, "zx", 0); zeroed[1] = jInt(s, "zy", 0); zeroed[2] = jInt(s, "zz", 0);
  int w = jInt(s, "wid", 0);
  if (jStr(s, "why", v, sizeof v)) { if (v[0] && (strcmp(v, sWhy) || w != wid)) whyMs = ms; strcpy(sWhy, v); }   // a new refusal shows 4 s
  wid = w;
  if (jStr(s, "undo", v, 4)) {
    if (v[0] && zeroPendMs && ms - zeroPendMs < 3000) { zeroPendMs = 0; zeroFlashMs = ms; undoUntil = ms + 4000; }   // the flash says Swarf took the zero
    if (!v[0] && undoUntil && ms - zeroSentMs > 800) undoUntil = 0;
  }
  if (jStr(s, "skin", v, 12)) {
    int t = !strcmp(v, "swarf") ? 0 : !strcmp(v, "classic") ? 2 : 1;
    if (t != themeIdx) { themeIdx = t; prefs.putUChar("skin", t); }
  }
  jSteps(s);
  jWords(s, "dn", sDn); jWords(s, "dl", sDl); jWords(s, "dr", sDr);
  hasPlate = jInt(s, "plate", 0);
  if (jStr(s, "pl", v, sizeof sPl) && strcmp(v, sPl)) { strcpy(sPl, v); if (!strcmp(sPl, "done")) plDoneSeen = false; if (!strcmp(sPl, "fail")) plFailSeen = false; }
  jStr(s, "pw", sPw, sizeof sPw);
  jStr(s, "ptr", sPtr, sizeof sPtr); jStr(s, "ovk", sOvk, sizeof sOvk);
  if (!jStr(s, "tl", sTl, sizeof sTl)) sTl[0] = 0; if (!jStr(s, "te", sTe, sizeof sTe)) sTe[0] = 0;
  ov = jInt(s, "ov", 100); pr = jInt(s, "pr", 0); px = jInt(s, "px", -1); py = jInt(s, "py", -1);
  int np = jInt(s, "pid", 0);
  if (np && np != pathId && np != pid) Serial.println("{\"k\":\"path\"}");   // ask once for a new path
  pid = np; if (!np) { pathN = 0; pathId = 0; }
}
static const char AX[3] = {'x', 'y', 'z'};

// ---------- encoder: 2 edges per detent, counted as they come ----------
static volatile int16_t encQ = 0;
static volatile uint32_t encEdgeMs = 0;
static volatile uint8_t encLast = 0;
static const int8_t QT[16] = {0, -1, 1, 0, 1, 0, 0, -1, -1, 0, 0, 1, 0, 1, -1, 0};
void IRAM_ATTR encIsr() {
  uint8_t now = (digitalRead(PIN_ENC_A) << 1) | digitalRead(PIN_ENC_B);
  if (now == encLast) return;
  encQ += QT[(encLast << 2) | now];
  encLast = now;
  encEdgeMs = millis();
}
static int takeClicks(uint32_t ms) {
  // 2 edges per detent, and turned slowly the two arrive far apart (a slow detent gives one edge per read).
  // So edges add up and every 2 make a click at once; a leftover edge waits for its pair. Resting on a detent (A == B)
  // with an odd leftover means an edge was missed: drop it, so the next detent is a whole click again.
  noInterrupts(); int qq = encQ; int n = qq / 2; encQ -= n * 2; int left = encQ; interrupts();
  if (n) Serial.printf("{\"k\":\"enc\",\"q\":%d,\"left\":%d}\n", n, left);   // clicks made and the edge left over: Swarf ignores it, probes read it
  if (!n && left && ms - encEdgeMs > 300) {
    uint8_t st = (digitalRead(PIN_ENC_A) << 1) | digitalRead(PIN_ENC_B);
    if (st == 0 || st == 3) { noInterrupts(); if (encQ == left) encQ = 0; interrupts(); }
  }
  return n;
}

// ---------- which face is up: one answer for input, drawing and the LEDs ----------
enum Face { F_NOLINK, F_LOST, F_OFF, F_RUN, F_PAUSE, F_TOUCH, F_FAIL, F_DONE, F_Q, F_JOG };
static int face(uint32_t ms) {
  if (!linked(ms)) return lostRun ? F_LOST : F_NOLINK;
  if (!strcmp(sState, "off")) return F_OFF;
  if (!strcmp(sState, "running")) return F_RUN;
  if (!strcmp(sState, "paused")) return F_PAUSE;
  if (!strcmp(sPl, "touching")) return F_TOUCH;
  if (!strcmp(sPl, "fail") && !plFailSeen) return F_FAIL;
  if (!strcmp(sPl, "done") && !plDoneSeen) return F_DONE;
  if (q >= 0) return F_Q;
  return F_JOG;
}
static bool moving(uint32_t ms) { return linked(ms) && !strcmp(sState, "moving"); }
static void dismiss() { if (!strcmp(sPl, "done")) plDoneSeen = true; if (!strcmp(sPl, "fail")) plFailSeen = true; Serial.println("{\"k\":\"seen\"}"); }

// ---------- layout (the same numbers in Swarf's swarf-dial-virtual.js) ----------
static constexpr int CX = 180, CY = 180;
// the face is round: each row is as wide as the glass allows at its height, clear of the rim and the ticks
static constexpr int PILL_Y = 232, PILL_H = 60, PILL_GAP = 6;
static constexpr int CHIP_Y = 162, CHIP_W = 236, CHIP_H = 60;
static constexpr int PLX = 120, PLY = 56, PLW = 120, PLH = 40;
static constexpr int PB = 96, PBX = CX - PB / 2, PBY = 60;   // clear of the header, and of the time left under it
// classic's square corners need narrower pills to stay off the ticks
static int pillW() { return T().bevel ? 72 : 78; }
static int pillX(int a) { return CX - (pillW() * 3 + PILL_GAP * 2) / 2 + a * (pillW() + PILL_GAP); }
static bool plateChip() { return axis == 2 && hasPlate; }

// a tap picks an axis, a step, or opens the plate's questions; never moves anything.
// Dropped when the switch was down around it (the whole face is the switch), right after a ring click, or too short.
static void endStep(uint32_t ms) { stepMode = false; jogMuteUntil = ms + 400; }   // the hand that sized the step rests before it jogs
static bool touchOk(uint32_t t0, uint32_t t1, uint32_t ms) {
  if (swSeenMs && swSeenMs + 150 >= t0 && swSeenMs <= t1 + 150) return false;
  if (t1 - t0 < 40) return false;
  if (flashMs && flashMs + 300 >= t0 && flashMs <= t1 + 300) return false;   // a finger turning the ring brushes the glass
  return face(ms) == F_JOG;
}
static void pickAxis(int a, uint32_t ms) { if (a != axis) { undoUntil = 0; jogMuteUntil = ms + 400; } axis = a; if (stepIdx > maxStep()) stepIdx = maxStep(); }   // a new axis rests the ring
// a sideways swipe: finger to the left = the next axis, to the right = the one before (as paging)
// A swipe may press the face a little on the way (the whole face is the switch): that press belongs to the swipe.
// Refused only for a ring click during it (a hand turning the ring brushes the glass) or step mode. A swipe left starts at the very
// right edge of the glass, so the rim is where swipes begin.
static const char* swipeWhy(int x, int y, uint32_t t0, uint32_t t1, uint32_t ms) {
  if (face(ms) != F_JOG) return "face";
  if (stepMode) return "stepmode";
  if (flashMs && flashMs + 300 >= t0 && flashMs <= t1 + 300) return "ring";
  return nullptr;
}
static void swipe(int dir, uint32_t ms) { pickAxis((axis + (dir < 0 ? 1 : 2)) % 3, ms); }
static void tap(int x, int y, uint32_t t0, uint32_t t1, uint32_t ms) {
  if (!touchOk(t0, t1, ms)) return;
  if (stepMode) { endStep(ms); return; }   // in step mode any tap is done
  // the hit boxes grow inward only: the outside of the glass is where the ring is gripped
  for (int a = 0; a < 3; a++) if (x >= pillX(a) - 3 && x < pillX(a) + pillW() + 3 && y >= PILL_Y - 8 && y < PILL_Y + PILL_H) {
    pickAxis(a, ms); return;
  }
  if (plateDrawn && x >= PLX - 6 && x < PLX + PLW + 6 && y >= PLY - 6 && y < PLY + PLH + 6) { q = 0; qMs = ms; return; }
  if (y >= CHIP_Y - 8 && y < CHIP_Y + CHIP_H + 8 && x >= CX - CHIP_W / 2 - 8 && x < CX + CHIP_W / 2 + 8) { stepMode = true; undoUntil = 0; }
}

// ---------- drawing ----------
static void bevelBox(int x, int y, int w, int h, bool sunk, uint32_t fill) {
  const Theme& t = T();
  fb.fillRect(x, y, w, h, c565(fill));
  uint16_t a = c565(sunk ? t.lo : t.hi), b = c565(sunk ? t.hi : t.lo);
  fb.drawFastHLine(x, y, w, a); fb.drawFastVLine(x, y, h, a);
  fb.drawFastHLine(x, y + h - 1, w, b); fb.drawFastVLine(x + w - 1, y, h, b);
}
static void pill(int x, int y, int w, int h, uint32_t fill, uint32_t edge, bool sunk, int edgeW = 1) {
  if (T().bevel) { bevelBox(x, y, w, h, sunk, fill); if (edgeW > 1) { fb.drawRect(x + 1, y + 1, w - 2, h - 2, c565(edge)); fb.drawRect(x + 2, y + 2, w - 4, h - 4, c565(edge)); } return; }
  fb.fillRoundRect(x, y, w, h, h / 2, c565(fill));
  for (int i = 0; i < edgeW; i++) fb.drawRoundRect(x + i, y + i, w - 2 * i, h - 2 * i, h / 2 - i, c565(edge));
}
static void text(const char* s, int x, int y, const lgfx::IFont* f, uint32_t col, textdatum_t d = middle_center) {
  fb.setFont(f); fb.setTextDatum(d); fb.setTextColor(c565(col)); fb.drawString(s, x, y);
}
// the largest of these fonts the words fit in, w px wide
static const lgfx::IFont* fit(const char* s, int w, const lgfx::IFont* a, const lgfx::IFont* b, const lgfx::IFont* c) {
  fb.setFont(a); if (fb.textWidth(s) <= w) return a;
  fb.setFont(b); if (fb.textWidth(s) <= w) return b;
  return c;
}
// up to three lines of at most n characters, broken at spaces, centred on y
static void text2(const char* s, int n, int y, int dy, const lgfx::IFont* f, uint32_t col) {
  char ln[3][48]; int k = 0, L = strlen(s), i = 0;
  while (i < L && k < 3) {
    while (s[i] == ' ') i++;
    int e = min(L, i + n);
    if (e < L) { int j = e; while (j > i && s[j] != ' ') j--; if (j > i) e = j; }
    snprintf(ln[k++], sizeof ln[0], "%.*s", min(e - i, 47), s + i); i = e;
  }
  for (int j = 0; j < k; j++) text(ln[j], CX, y - (k - 1) * dy / 2 + j * dy, f, col);
}
static void drawPath(const Theme& t) {
  if (pathN < 4) return;
  int n = pathN / 2, done = (int)(pr / 1000.0f * n);
  auto P = [&](int i, int& x, int& y) { x = PBX + path[2 * i] * PB / 255; y = PBY + PB - path[2 * i + 1] * PB / 255; };
  for (int i = 1; i < n; i++) {
    int x0, y0, x1, y1; P(i - 1, x0, y0); P(i, x1, y1);
    if (i <= done) { uint16_t c = c565(t.accent); for (int o = -1; o <= 1; o++) { fb.drawLine(x0 + o, y0, x1 + o, y1, c); fb.drawLine(x0, y0 + o, x1, y1 + o, c); } }
    else fb.drawLine(x0, y0, x1, y1, c565(t.ink2));
  }
  if (px >= 0 && py >= 0 && px <= 255 && py <= 255) fb.fillCircle(PBX + px * PB / 255, PBY + PB - py * PB / 255, 5, c565(t.accent));
}
// STOP: a pill with a ring mark, never the e-stop's mushroom; a touch on it stops (as the press does)
static constexpr int STOP_W = 230, STOP_H = 56;
static void stopPill(int y, const Theme& t) {
  stopY = y;
  pill(CX - STOP_W / 2, y, STOP_W, STOP_H, t.stop, themeIdx == 0 ? 0xE8E2D6UL : t.stop, false, themeIdx == 0 ? 2 : 1);   // swarf: STOP apart from the red accent
  int cy = y + STOP_H / 2;
  fb.fillCircle(CX - 62, cy, 12, c565(0xFFFFFFUL)); fb.fillCircle(CX - 62, cy, 7, c565(t.stop)); fb.fillCircle(CX - 62, cy, 4, c565(0xFFFFFFUL));
  text("STOP", CX + 14, cy + 1, &fonts::DejaVu40, 0xFFFFFFUL);
}
static bool onStop(int x, int y) { return stopY >= 0 && y >= stopY - 8 && y < stopY + STOP_H + 8 && x >= CX - STOP_W / 2 - 6 && x < CX + STOP_W / 2 + 6; }
// a button's edge: the swarf skin's line is too dark on its pane, glass gets a 2 px shadow so a white pill reads through dust
static uint32_t idleEdge(const Theme& t) { return themeIdx == 0 ? t.tick : t.line; }
static void shadow(int x, int y, int w, int h) { if (themeIdx == 1) { fb.drawRoundRect(x, y + 1, w, h + 1, h / 2, c565(0xD9DADBUL)); fb.drawRoundRect(x, y + 2, w, h, h / 2, c565(0xE4E5E6UL)); } }
// a faux italic: the word drawn in a 1-bit scratch sprite, then copied leaning right (DejaVu has no italic here)
static LGFX_Sprite itl;
static int italicText(const char* s, int x, int y, const lgfx::IFont* f, uint32_t col) {   // x = left, y = middle; returns the width
  fb.setFont(f); int w = fb.textWidth(s) + 8, h = fb.fontHeight();
  if (itl.width() < w || itl.height() < h) { itl.deleteSprite(); itl.setColorDepth(1); itl.createSprite(w, h); }
  itl.fillScreen(0); itl.setFont(f); itl.setTextDatum(top_left); itl.setTextColor(1); itl.drawString(s, 0, 0);
  uint16_t c = c565(col); int y0 = y - h / 2;
  for (int r = 0; r < h; r++) { int sh = (h - 1 - r) * 22 / 100; for (int i = 0; i < w; i++) if (itl.readPixel(i, r)) fb.drawPixel(x + i + sh, y0 + r, c); }
  return w - 8;
}
// which way each turn goes, said on the rim either side of the 12 o'clock index (jog face only). Right = the ring turned clockwise.
// Angles in degrees, 0 = 3 o'clock; the left side is the right mirrored (-180 - a). The same numbers in the virtual dial.
static constexpr int ARR_R = 150, ARR_W = 6, ARR_A0 = -62, ARR_A1 = -36, ARR_HEAD = 10;
static void arrowShape(int side, uint32_t col) {
  auto m = [&](float a) { return side > 0 ? a : -180 - a; };
  auto P = [&](float a, int r, int& x, int& y) { float d = m(a) * DEG_TO_RAD; x = CX + lroundf(cosf(d) * r); y = CY + lroundf(sinf(d) * r); };
  uint16_t c = c565(col);
  int lo = ARR_R - ARR_W / 2, hi = ARR_R + ARR_W / 2;
  if (side > 0) fb.fillArc(CX, CY, hi, lo, ARR_A0, ARR_A1, c); else fb.fillArc(CX, CY, hi, lo, m(ARR_A1), m(ARR_A0), c);
  int bx, by, cx, cy, tx, ty; P(ARR_A1, ARR_R + ARR_HEAD, bx, by); P(ARR_A1, ARR_R - ARR_HEAD, cx, cy); P(ARR_A1 + 11, ARR_R, tx, ty);
  fb.fillTriangle(bx, by, tx, ty, cx, cy, c);
}
static void jogArrows(uint32_t ms, bool mute, const Theme& t, uint32_t ac, bool label) {
  const char* w[2] = {sDl[axis], sDr[axis]};   // [0] = left, [1] = right
  bool flash = ms - flashMs < 160;
  uint32_t col = mute || stepMode ? t.ink2 : ac;
  for (int i = 0; i < 2; i++) {
    if (!w[i][0]) continue;   // an older Swarf says nothing: no arrow
    int side = i ? 1 : -1;
    arrowShape(side, flash && !mute && flashDir == side ? mix(col, t.ink, 0.5f) : col);
  }
  if (!label) return;
  uint32_t wc = mute ? t.ink2 : ac;
  if (plateDrawn) {   // Z with the plate button: no room for words beside it, so a chevron each side: up on the right, down on the left
    for (int i = 0; i < 2; i++) {
      if (!w[i][0]) continue;
      int x = CX + (i ? 79 : -79), y = PLY + PLH / 2 + 1;
      if (i) fb.fillTriangle(x - 9, y + 8, x + 9, y + 8, x, y - 8, c565(wc)); else fb.fillTriangle(x - 9, y - 8, x + 9, y - 8, x, y + 8, c565(wc));
    }
    return;
  }
  // the subject once, centred between the arrows (18, grey); the destinations 24 in the axis colour, each clear of its arrow by 8 px
  const int yD = 90, yN = 64;
  if (sDn[axis][0]) text(sDn[axis], CX, yN, &fonts::DejaVu18, t.ink2);
  fb.setFont(&fonts::DejaVu24);
  for (int i = 0; i < 2; i++) {
    if (!w[i][0]) continue;
    float dy = (float)(CY - (yD + 12)); int lim = (int)sqrtf(139.0f * 139 - dy * dy);
    int off = max(6, min(14, lim - (int)fb.textWidth(w[i])));
    text(w[i], CX + (i ? off : -off), yD, &fonts::DejaVu24, wc, i ? middle_left : middle_right);
  }
}
static void header(uint32_t ms, const Theme& t) {
  bool live = linked(ms);
  char h[40];
  // not linked, the name: SwarfDial, run together, Dial in italic
  if (!live) snprintf(h, sizeof h, "Swarf"); else snprintf(h, sizeof h, "%s", sMachine[0] ? sMachine : "swarf");   // the name only: "ShopBot  running" ran into the rim
  fb.setFont(&fonts::DejaVu24);
  int wD = live ? 0 : fb.textWidth("Dial") + 3;
  int w = fb.textWidth(h) + wD + 16;
  // unlinked, the dot breathes: on and waiting, not frozen
  float wave = 0.5f + 0.5f * sinf(ms / 1000.0f * PI);
  fb.fillCircle(CX - w / 2 + 5, 40, 5, c565(live ? t.ok : mix(t.bg, t.ink2, 0.25f + 0.75f * wave)));
  text(h, CX - w / 2 + 16, 40, &fonts::DejaVu24, t.ink2, middle_left);
  if (!live) { fb.setFont(&fonts::DejaVu24); italicText("Dial", CX - w / 2 + 16 + fb.textWidth(h), 40, &fonts::DejaVu24, t.ink2); }
}

static void draw(uint32_t ms) {
  const Theme& t = T();
  int f = face(ms);
  bool mute = ms < jogMuteUntil;
  uint32_t ac = axisCol(axis);
  stopY = -1; plateDrawn = false;
  fb.fillScreen(c565(t.bg));
  for (int i = 0; i < 60; i++) {
    float a = (i * 6 + tickTurn * 6) * DEG_TO_RAD - HALF_PI;
    bool major = (((i + tickTurn) % 5) + 5) % 5 == 0;
    int r0 = major ? 164 : 169, r1 = 176;
    fb.drawLine(CX + cosf(a) * r0, CY + sinf(a) * r0, CX + cosf(a) * r1, CY + sinf(a) * r1, c565(t.tick));
  }
  // the 12 o'clock index: the axis the ring moves (grey while the ring must rest)
  if (f == F_JOG) fb.fillArc(CX, CY, 179, 160, -93, -87, c565(stepMode ? t.ink : mute ? t.ink2 : ac));
  if (zeroHold > 0) fb.fillArc(CX, CY, 179, 171, -90, -90 + 360 * zeroHold, c565(ac));
  if (ms < undoUntil) fb.fillArc(CX, CY, 179, 175, -90, -90 + 360 * ((undoUntil - ms) / 4000.0f), c565(t.warn));
  if (undoHold > 0) fb.fillArc(CX, CY, 175, 168, -90 - 360 * undoHold, -90, c565(t.warn));   // the second hold runs backwards
  if (f == F_RUN || (f == F_PAUSE && (ms / 500) % 2)) fb.fillArc(CX, CY, 179, 172, -90, -90 + 360 * fmaxf(0.002f, pr / 1000.0f), c565(t.accent));
  if (resumeHold > 0) fb.fillArc(CX, CY, 179, 171, -90, -90 + 360 * resumeHold, c565(t.ok));
  if (f == F_Q && ms - qMs > Q_MS - 5000) fb.fillArc(CX, CY, 179, 175, -90, -90 + 360 * ((Q_MS - (ms - qMs)) / 5000.0f), c565(t.warn));
  if (ms - flashMs < 160 && (f == F_JOG || f == F_RUN) && (!mute || stepMode)) { float a0 = flashDir > 0 ? -78 : -102; fb.fillArc(CX, CY, 179, 171, a0 - 6, a0 + 6, c565(f == F_RUN ? t.accent : stepMode ? t.ink : ac)); }

  if (f != F_LOST) header(ms, t);
  char b[48];
  switch (f) {
    case F_NOLINK: {
      // the way in, one step a line (24 px is the smallest text anywhere)
      text("plug in >", CX, 112, &fonts::DejaVu24, t.ink);
      text("launch swarf >", CX, 148, &fonts::DejaVu24, t.ink);
      text("open control >", CX, 184, &fonts::DejaVu24, t.ink);
      fb.setFont(&fonts::DejaVu24); int w1 = fb.textWidth("click "), w2 = fb.textWidth("dial");
      int x0 = CX - (w1 + w2 + 4) / 2;
      text("click ", x0, 220, &fonts::DejaVu24, t.ink, middle_left);
      italicText("dial", x0 + w1, 220, &fonts::DejaVu24, t.ink);
      text("hold = off", CX, 282, &fonts::DejaVu24, t.ink2);
      if (offHold > 0) fb.fillArc(CX, CY, 179, 171, -90, -90 + 360 * offHold, c565(t.ink2));
      break;
    }
    case F_LOST:
      text("no link", CX, 150, &fonts::DejaVu40, t.stop);
      text("use the e-stop", CX, 200, &fonts::DejaVu24, t.ink);
      text("press = ok", CX, 254, &fonts::DejaVu24, t.ink2);
      break;
    case F_OFF:
      text("connect the machine", CX, 165, &fonts::DejaVu24, t.ink);
      text("in swarf control", CX, 199, &fonts::DejaVu24, t.ink2);
      break;
    case F_RUN: case F_PAUSE: {
      // the big line is the time left (the rim and the LEDs show how far along); under it when it ends, or the feed
      // once it is changed (said as feed, so it never reads as the job's progress)
      bool hasPath = pathN >= 4, off = ov != 100;
      bool alt = (ms / 2500) % 2;   // the bottom line takes turns: what the press (or hold) does, then that STOP is a touch
      if (hasPath) drawPath(t);
      char fd[24]; snprintf(fd, sizeof fd, "%s %d%%", strcmp(sOvk, "air") ? "feed" : "air", ov);
      auto feedLine = [&](int y) {
        fb.setFont(&fonts::DejaVu24); int w = fb.textWidth(fd);
        int x = CX - w / 2 - 14; if (ov > 100) fb.fillTriangle(x - 6, y + 5, x + 6, y + 5, x, y - 6, c565(t.warn)); else fb.fillTriangle(x - 6, y - 5, x + 6, y - 5, x, y + 6, c565(t.warn));
        text(fd, CX, y, &fonts::DejaVu24, t.warn);
      };
      if (f == F_PAUSE) {
        text("paused", CX, hasPath ? 182 : 130, hasPath ? &fonts::DejaVu40 : &fonts::DejaVu56, t.warn);
        text("hold 2 s = resume", CX, hasPath ? 214 : 190, &fonts::DejaVu24, t.ok);
        stopPill(232, t);
        text(alt ? "tap STOP = stop" : "router comes on", CX, 304, &fonts::DejaVu24, alt ? t.ink2 : t.warn);
        break;
      }
      if (hasPath) {
        if (sTl[0]) snprintf(b, sizeof b, "%s left", sTl); else snprintf(b, sizeof b, "%d%%", pr / 10);
        text(b, CX, 182, fit(b, 280, &fonts::DejaVu40, &fonts::DejaVu24, &fonts::DejaVu24), t.ink);
        if (off) feedLine(214);
        else if (sTe[0]) { snprintf(b, sizeof b, "done %s", sTe); text(b, CX, 214, &fonts::DejaVu24, t.ink2); }
      } else {
        if (sTl[0]) {
          text(sTl, CX, 116, fit(sTl, 290, &fonts::DejaVu72, &fonts::DejaVu56, &fonts::DejaVu40), t.ink);
          if (sTe[0]) snprintf(b, sizeof b, "left, done %s", sTe); else snprintf(b, sizeof b, "left");
          text(b, CX, 170, &fonts::DejaVu24, t.ink2);
        } else { snprintf(b, sizeof b, "%d%%", pr / 10); text(b, CX, 130, &fonts::DejaVu72, t.ink); }
        if (off) feedLine(204);
      }
      stopPill(232, t);
      text(alt ? "tap STOP = stop" : "press = pause", CX, 304, &fonts::DejaVu24, t.ink2);
      break;
    }
    case F_TOUCH:
      text("Z plate", CX, 106, &fonts::DejaVu24, axisCol(2));
      text("touching off", CX, 156, &fonts::DejaVu40, t.ink);
      stopPill(210, t);
      text((ms / 2500) % 2 ? "tap STOP = stop" : "press = stop", CX, 300, &fonts::DejaVu24, t.ink2);
      break;
    case F_DONE:
      text("Z zero set", CX, 130, &fonts::DejaVu40, axisCol(2));
      text("put the plate", CX, 186, &fonts::DejaVu24, t.ink);
      text("and the clip away", CX, 216, &fonts::DejaVu24, t.ink);
      text("press = done", CX, 270, &fonts::DejaVu24, t.ink2);
      break;
    case F_FAIL:
      text("Z not set", CX, 130, &fonts::DejaVu40, t.stop);
      text2(sPw[0] ? sPw : "stopped", 15, 200, 28, &fonts::DejaVu24, t.ink);
      text("press = ok", CX, 270, &fonts::DejaVu24, t.ink2);
      break;
    case F_Q: {
      snprintf(b, sizeof b, "Z plate  %d of %d", q + 1, NQ); text(b, CX, 88, &fonts::DejaVu24, axisCol(2));
      text(Q1[q], CX, 146, &fonts::DejaVu24, t.ink);
      const char* at = strchr(Q2[q], '@');
      if (at) snprintf(b, sizeof b, "%.*s%s%s", (int)(at - Q2[q]), Q2[q], sPtr, at + 1); else snprintf(b, sizeof b, "%s", Q2[q]);
      text(b, CX, Q3[q][0] ? 182 : 190, &fonts::DejaVu24, t.ink2);
      if (Q3[q][0]) text(Q3[q], CX, 212, &fonts::DejaVu24, t.ink);
      pill(CX - 115, 244, 230, 46, t.bg, axisCol(2), false, 2);   // an outline: the press answers, a touch here does nothing
      text(q == NQ - 1 ? "press = touch off" : "press = yes", CX, 267, &fonts::DejaVu24, axisCol(2));
      text("turn = back", CX, 312, &fonts::DejaVu24, t.ink2);
      break;
    }
    case F_JOG: {
      bool big = stepIdx >= maxStep();
      uint32_t stepCol = big ? t.warn : ac;
      if (stepMode) {   // the step, big: the ring sizes it, a press (or a tap) goes back to jogging
        snprintf(b, sizeof b, "%c step", 'X' + axis); text(b, CX, 86, &fonts::DejaVu24, ac);
        const char* sv = stepStr(stepIdx);
        fb.setFont(&fonts::DejaVu72);
        text(sv, CX, 152, fb.textWidth(sv) <= 270 ? &fonts::DejaVu72 : &fonts::DejaVu56, big ? t.warn : t.ink);
        text(isNum(sv) ? sUnits : "keeps going", CX, 206, &fonts::DejaVu24, t.ink2);
        int n = maxStep() + 1, bw = 16, gap = 8, x0 = CX - (n * bw + (n - 1) * gap) / 2;
        for (int k = 0; k < n; k++) { int h = 12 + k * 36 / max(1, n - 1); fb.fillRect(x0 + k * (bw + gap), 266 - h, bw, h, c565(k <= stepIdx ? stepCol : t.line)); }
        text("press = done", CX, 298, &fonts::DejaVu24, t.ink2);
        break;
      }
      // the top band: a refusal (seen because the band is usually empty), else the Z plate button
      if (sWhy[0] && ms - whyMs < 4000) text2(sWhy, 15, 83, 26, &fonts::DejaVu24, t.warn);
      else if (plateChip()) { plateDrawn = true; pill(PLX, PLY, PLW, PLH, t.pane, axisCol(2), false); shadow(PLX, PLY, PLW, PLH); text("Z plate", CX, PLY + PLH / 2 + 1, &fonts::DejaVu24, axisCol(2)); }
      jogArrows(ms, mute, t, ac, !(sWhy[0] && ms - whyMs < 4000));
      // the axis and where it is: as big as the glass allows; a long number drops the letter before the size
      char L[2] = {(char)('X' + axis), 0};
      fb.setFont(&fonts::DejaVu56); int vw = fb.textWidth(sPos[axis]);
      fb.setFont(&fonts::DejaVu40); int lw = fb.textWidth(L);
      const lgfx::IFont* vf = &fonts::DejaVu56; bool letter = true;
      if (lw + 12 + vw > 290) { letter = false; if (vw > 290) { vf = &fonts::DejaVu40; fb.setFont(vf); vw = fb.textWidth(sPos[axis]); } }
      int gx = CX - ((letter ? lw + 12 : 0) + vw) / 2;
      if (letter) text(L, gx, 150, &fonts::DejaVu40, ac, baseline_left);
      text(sPos[axis], gx + (letter ? lw + 12 : 0), 150, vf, zeroed[axis] ? t.ink : t.ink2, baseline_left);
      // the step button: tap it, then the ring sizes the step
      pill(CX - CHIP_W / 2, CHIP_Y, CHIP_W, CHIP_H, t.pane, big ? t.warn : idleEdge(t), false, big ? 2 : 1);
      shadow(CX - CHIP_W / 2, CHIP_Y, CHIP_W, CHIP_H);
      {
        const char* sv = stepStr(stepIdx);
        int n = maxStep() + 1, bw = n > 6 ? 5 : 6, bg = n > 6 ? 2 : 3, barsW = n * bw + (n - 1) * bg;   // up to 8 steps (X/Y to 250 mm)
        const lgfx::IFont* sf = &fonts::DejaVu40;
        fb.setFont(sf); int sw = fb.textWidth(sv);
        fb.setFont(&fonts::DejaVu24); int uw = isNum(sv) ? fb.textWidth(sUnits) : 0;
        if (barsW + 12 + sw + 6 + uw > CHIP_W - 24) { sf = &fonts::DejaVu24; fb.setFont(sf); sw = fb.textWidth(sv); }
        int x0 = CX - (barsW + 12 + sw + 6 + uw) / 2, cy = CHIP_Y + CHIP_H / 2;
        for (int k = 0; k < n; k++) { int h = 8 + k * 26 / max(1, n - 1); fb.fillRect(x0 + k * (bw + bg), cy + 17 - h, bw, h, c565(k <= stepIdx ? stepCol : t.line)); }
        text(sv, x0 + barsW + 12, cy + 2, sf, big ? t.warn : t.ink, middle_left);
        if (uw) text(sUnits, x0 + barsW + 12 + sw + 6, cy + 6, &fonts::DejaVu24, t.ink2, middle_left);
      }
      for (int a = 0; a < 3; a++) {
        bool on = a == axis; int pw = pillW();
        uint32_t fill = on ? (t.bevel ? t.pane : axisCol(a)) : t.pane;
        pill(pillX(a), PILL_Y, pw, PILL_H, fill, on ? axisCol(a) : idleEdge(t), on);
        if (!on) shadow(pillX(a), PILL_Y, pw, PILL_H);
        char s2[2] = {(char)('X' + a), 0};
        text(s2, pillX(a) + pw / 2, PILL_Y + PILL_H / 2 - 3, &fonts::DejaVu40, on ? (t.bevel ? axisCol(a) : t.onAccent) : axisCol(a));
        if (zeroed[a]) fb.fillRect(pillX(a) + pw / 2 - 17, PILL_Y + PILL_H - 11, 34, 6, c565(on && !t.bevel ? t.onAccent : axisCol(a)));
        if (on && t.bevel) fb.fillRect(pillX(a) + 4, PILL_Y - 5, pw - 8, 4, c565(0xFFCC00UL));   // the yellow tab
      }
      // the hold, said where nothing else is: zero is the main act and the face says how
      if (moving(ms) || ms < stopUntil) text("press = stop", CX, 314, &fonts::DejaVu24, t.stop);
      else if (ms < undoUntil) text("hold = undo", CX, 314, &fonts::DejaVu24, t.warn);
      else text("hold = zero", CX, 314, &fonts::DejaVu24, t.ink2);
      break;
    }
  }
}

// ---------- LED ring: the state, readable across the room ----------
static void leds(uint32_t ms, int f) {
  static uint32_t last = 0; if (ms - last < 33) return; last = ms;
  const uint32_t AMBER = 0xFFB020UL, RED = 0xFF2020UL, GREEN = 0x30D060UL, WHITE = 0xFFFFFFUL;
  const uint32_t AXC[3] = {THEMES[0].x, THEMES[0].y, THEMES[0].z};
  uint32_t L[RING_N];
  auto all = [&](uint32_t c) { for (int i = 0; i < RING_N; i++) L[i] = c; };
  auto dim = [](uint32_t c, float k) { return mix(0, c, k); };
  float wave = 0.5f + 0.5f * sinf(ms / 1000.0f * PI);   // 2 s breath
  if (f == F_NOLINK) { all(0); L[0] = dim(WHITE, 0.15f + 0.35f * wave); }
  else if (f == F_LOST) all((ms / 250) % 2 ? RED : 0);
  else if (f == F_RUN) { int n = pr * RING_N / 1000; for (int i = 0; i < RING_N; i++) L[i] = i < n ? WHITE : i == n ? dim(WHITE, 0.3f + 0.7f * (0.5f + 0.5f * sinf(ms / 160.0f))) : 0; }
  else if (f == F_PAUSE) all((ms / 500) % 2 ? AMBER : 0);
  else if (f == F_TOUCH) { int h = (ms / 250) % RING_N; for (int i = 0; i < RING_N; i++) L[i] = i == h ? AXC[2] : dim(AXC[2], 0.15f); }
  else if (f == F_Q) all(dim(AXC[2], 0.35f + 0.4f * (0.5f + 0.5f * sinf(ms / 1500.0f * TWO_PI))));
  else if (f == F_DONE) all(GREEN);
  else if (f == F_FAIL) all(RED);
  else if (f == F_OFF) all(dim(WHITE, 0.1f));
  else if (sWhy[0] && ms - whyMs < 600 && (ms - whyMs) % 300 < 150) all(AMBER);   // a refusal: two amber blinks
  else if (stepMode) { int n = (stepIdx + 1) * RING_N / (maxStep() + 1); for (int i = 0; i < RING_N; i++) L[i] = i < n ? WHITE : dim(WHITE, 0.08f); }
  else if (ms - zeroFlashMs < 150) all(WHITE);
  else if (zeroHold > 0) { int n = (int)ceilf(zeroHold * RING_N); for (int i = 0; i < RING_N; i++) L[i] = i < n ? AXC[axis] : dim(AXC[axis], 0.2f); }
  else if (ms < undoUntil) { int n = (int)ceilf((undoUntil - ms) / 4000.0f * RING_N); for (int i = 0; i < RING_N; i++) L[i] = i < n ? AMBER : 0; }
  else { int k = ((tickTurn % RING_N) + RING_N) % RING_N; for (int i = 0; i < RING_N; i++) L[i] = i == k ? AXC[axis] : dim(AXC[axis], 0.2f); }
  for (int i = 0; i < RING_N; i++) ring.setPixelColor(i, ring.Color((L[i] >> 16) & 255, (L[i] >> 8) & 255, L[i] & 255));
  ring.show();
}

void setup() {
  // its own USB name (Espressif's vendor id 0x303A stays, so Swarf still finds it); the chip's built-in port could only say "USB JTAG/serial debug unit"
  USB.productName("Swarf Dial");
  USB.manufacturerName("renato.design");
  Serial.setRxBufferSize(4096);
  Serial.begin(115200);
  USB.begin();   // after the names: the device shows up as "Swarf Dial"
  pinMode(PIN_POWER_LED, OUTPUT); digitalWrite(PIN_POWER_LED, LOW);
  pinMode(PIN_RAIL1, OUTPUT); pinMode(PIN_RAIL2, OUTPUT);
  digitalWrite(PIN_RAIL1, HIGH); digitalWrite(PIN_RAIL2, HIGH);
  ledcAttach(PIN_BL, 5000, 8); ledcWrite(PIN_BL, 200);
  Wire.setPins(TP_SDA, TP_SCL); Wire.begin();
  lcd.init(); lcd.fillScreen(TFT_BLACK);
  touch.begin(mode_touch);
  pinMode(PIN_RING_POWER, OUTPUT); digitalWrite(PIN_RING_POWER, HIGH);   // without this the LEDs get data and no power
  ring.begin(); ring.setBrightness(160); ring.clear(); ring.show();
  pinMode(PIN_ENC_A, INPUT); pinMode(PIN_ENC_B, INPUT); pinMode(PIN_ENC_SW, INPUT_PULLUP);
  encLast = (digitalRead(PIN_ENC_A) << 1) | digitalRead(PIN_ENC_B);
  attachInterrupt(PIN_ENC_A, encIsr, CHANGE); attachInterrupt(PIN_ENC_B, encIsr, CHANGE);
  prefs.begin("swarfdial", false);
  themeIdx = constrain(prefs.getUChar("skin", 1), 0, 2);
  fb.setPsram(true); fb.setColorDepth(16);
  if (!fb.createSprite(360, 360)) Serial.println("frame alloc failed");
  lcd.startWrite();
  draw(millis()); fb.pushSprite(0, 0);   // something on the glass at once: the waiting face
}

void loop() {
  uint32_t ms = millis();
  static char line[4096]; static int n = 0;
  static bool shot = false;
  while (Serial.available()) {
    int c = Serial.read();
    if (c == 'S' && n == 0) { shot = true; continue; }
    if (c == '\n') { line[n] = 0; if (n && line[0] == '{') onLine(line, ms); n = 0; }
    else if (n < (int)sizeof line - 1) line[n++] = (char)c;
  }
  bool live = linked(ms);
  if (wasLive && !live && (!strcmp(sState, "running") || !strcmp(sState, "paused") || !strcmp(sPl, "touching"))) lostRun = true;
  if (live) lostRun = false;
  wasLive = live;
  int f = face(ms);
  // leaving a question, a result, the touch off or a run: the ring rests before it jogs
  static int lastFace = F_NOLINK;
  static bool faceChanged = false;
  if (f != lastFace) {
    if (f == F_JOG && lastFace != F_NOLINK && lastFace != F_OFF) jogMuteUntil = ms + MUTE_MS;
    // back from a run or the plate: a step over the default falls back to it
    if (f == F_JOG && (lastFace == F_RUN || lastFace == F_PAUSE || lastFace == F_TOUCH || lastFace == F_DONE || lastFace == F_FAIL)) { stepI[0] = min(stepI[0], defS); stepI[1] = min(stepI[1], defSZ); }
    lastFace = f; faceChanged = true;
  }

  // the push switch, debounced: a release counts after 25 ms high; a new press is ignored for 60 ms after one.
  // A press that stops something acts on the first low.
  static bool btn = false, fired = false; static uint32_t btnT0 = 0, mutedUntil = 0, highSince = 0, releasedMs = 0;
  bool raw = digitalRead(PIN_ENC_SW) == LOW;
  if (raw) { highSince = 0; swSeenMs = ms; } else if (!highSince) highSince = ms;
  bool sw = btn ? !(highSince && ms - highSince >= 25) : (raw && ms - releasedMs > 60);
  if (faceChanged) { faceChanged = false; if (btn) fired = true; }   // a held press doesn't carry into a new face (a pause that became a zero)

  // off (soft: USB keeps it powered): any turn or press wakes it, and so does Swarf connecting; the waking touch does nothing else
  if (asleep) {
    int dd = takeClicks(ms);
    if (dd || raw || live) {
      asleep = false; lastInputMs = ms; ledcWrite(PIN_BL, 200);
      btn = raw; fired = true; mutedUntil = ms + 300; offHold = 0;   // the wake press is swallowed
      highSince = raw ? 0 : ms;
    } else { delay(20); return; }
  }
  if (raw || ms - flashMs < 50 || live) lastInputMs = ms;   // linked, it never sleeps (a link lost after a long job must show "no link")
  if (moving(ms)) stopUntil = ms + 1000;
  if (lastClickMs && ms - lastClickMs > 60000) { lastClickMs = 0; stepI[0] = min(stepI[0], defS); stepI[1] = min(stepI[1], defSZ); }   // a minute untouched: big steps fall back to the default
  if (!live && !lostRun && ms - lastInputMs > SLEEP_MS) { asleep = true; ledcWrite(PIN_BL, 0); ring.clear(); ring.show(); fb.fillScreen(TFT_BLACK); fb.pushSprite(0, 0); return; }

  // touch: a tap, unless the switch was down around it
  static bool tDown = false, tSw = false; static int tx = 0, ty = 0, tx1 = 0, ty1 = 0, tG = 0; static uint32_t tLast = 0, tStart = 0;
  if (touch.available() && touch.finger_num > 0 && !(touch.x == 0 && touch.y == 0)) {
    if (touch.gesture_id) tG = touch.gesture_id;
    if (!tDown) {
      tDown = true; tSw = false; tG = touch.gesture_id; tStart = ms; tx = touch.x; ty = touch.y;
      int ff = face(ms);
      // STOP: armed on the touch, sent 150 ms later unless the switch closed (a press pauses; a thumb on the pill must not stop instead).
      // A touch starting at the rim is a hand on the ring trimming the feed.
      if ((ff == F_RUN || ff == F_PAUSE || ff == F_TOUCH) && onStop(tx, ty) && (tx - CX) * (tx - CX) + (ty - CY) * (ty - CY) <= 150 * 150) stopArmMs = ms;
    }
    tx1 = touch.x; ty1 = touch.y; tLast = ms;
    if (raw) tSw = true;
    // a finger sliding is not a hold: the zero (or undo) a slight press began is called off
    if (btn && !fired && (abs(tx1 - tx) > 25 || abs(ty1 - ty) > 25)) { fired = true; zeroHold = 0; undoHold = 0; }
  } else if (tDown && ms - tLast > 120) {
    tDown = false;
    int dx = tx1 - tx, dy = ty1 - ty;
    const char* r = "none";
    bool sideways = abs(dx) >= 45 && abs(dx) * 5 > abs(dy) * 6 && tLast - tStart < 1200;
    if (sideways) {
      const char* why = swipeWhy(tx, ty, tStart, tLast, ms);
      if (!why) { swipe(dx, ms); pressHeld = 0; if (btn) fired = true; r = dx < 0 ? "swipe-next" : "swipe-back"; }
      else r = why;
    } else if (btn || tSw) r = "press";
    else if (abs(dx) < 30 && abs(dy) < 30 && ms - tStart < 700) { tap(tx, ty, tStart, tLast, ms); r = "tap"; }
    // a press the swipe's finger made, held back until now: not a swipe after all, so it is the press it was
    if (pressHeld) { if (face(ms) == F_JOG && !stepMode) pickAxis((axis + 1) % 3, ms); pressHeld = 0; }
    Serial.printf("{\"k\":\"tr\",\"x0\":%d,\"y0\":%d,\"x1\":%d,\"y1\":%d,\"ms\":%d,\"sw\":%d,\"g\":%d,\"r\":\"%s\"}\n", tx, ty, tx1, ty1, (int)(tLast - tStart), tSw ? 1 : 0, tG, r);
  }

  if (stopArmMs) {
    int ff = face(ms);
    if (swSeenMs >= stopArmMs || !(ff == F_RUN || ff == F_PAUSE || ff == F_TOUCH)) stopArmMs = 0;
    else if (ms - stopArmMs >= 150) { stopArmMs = 0; Serial.println("{\"k\":\"stop\"}"); q = -1; }
  }

  // the ring
  int d = takeClicks(ms);
  if (d && (sw || ms < mutedUntil)) d = 0;   // pressing torques the ring: ignore those clicks
  if (d) {
    int dir = d > 0 ? 1 : -1;
    tickTurn += d; flashMs = ms; flashDir = dir;
    if (f == F_RUN || f == F_PAUSE) Serial.printf("{\"k\":\"feed\",\"n\":%d}\n", dir);
    else if (f == F_Q) q = -1;                                         // turn = back
    else if (f == F_DONE || f == F_FAIL) dismiss();                    // a turn only clears the face
    else if (f == F_JOG && stepMode) stepIdx = constrain(stepIdx + dir, 0, maxStep());   // never moves the machine
    else if (f == F_JOG) {
      if (ms < jogMuteUntil) jogMuteUntil = ms + 400;                  // the ring must rest before it jogs again
      else {
        undoUntil = 0;                                                 // a jog ends the undo window
        // every click goes out, as the signed count of this read (2-3 clicks in one read are not lost); Swarf banks them
        Serial.printf("{\"k\":\"jog\",\"a\":\"%c\",\"i\":%d,\"n\":%d}\n", AX[axis], stepIdx, d); lastClickMs = ms; stopUntil = ms + 1000;
      }
    }
  }
  // the press: a stop at once while anything moves; otherwise acted on when it lifts
  if (sw && !btn) {
    btn = true; fired = false; btnT0 = ms;
    if (f == F_RUN) { Serial.println("{\"k\":\"pause\"}"); fired = true; }   // as Swarf's keys: a press holds the job
    else if (f == F_TOUCH || (f != F_PAUSE && (moving(ms) || (f == F_JOG && ms < stopUntil)))) { Serial.println("{\"k\":\"stop\"}"); fired = true; q = -1; }   // late or panicked: a stop, never a zero or an axis
  }
  // paused: hold the press 2 s = resume (what the laptop's resume button does)
  if (sw && btn && !fired && f == F_PAUSE) {
    resumeHold = constrain(((int)(ms - btnT0) - 300) / 1700.0f, 0, 1);   // 2 s: the router starts
    if (resumeHold >= 1) { fired = true; resumeHold = 0; Serial.println("{\"k\":\"resume\"}"); }
  }
  // unlinked: hold the press 3 s = off
  if (sw && btn && !fired && f == F_NOLINK) {
    offHold = constrain(((int)(ms - btnT0) - 300) / 2700.0f, 0, 1);
    if (offHold >= 1) { fired = true; offHold = 0; asleep = true; ledcWrite(PIN_BL, 0); ring.clear(); ring.show(); fb.fillScreen(TFT_BLACK); fb.pushSprite(0, 0); return; }
  }
  if (sw && btn && !fired && f == F_JOG && !moving(ms) && !stepMode) {
    if (ms < undoUntil) {                     // inside the undo window a second hold takes the zero back
      undoHold = constrain((ms - btnT0) / 600.0f, 0, 1);
      if (undoHold >= 1) { fired = true; undoHold = 0; Serial.println("{\"k\":\"undo\"}"); undoUntil = 0; }
    } else {
      zeroHold = constrain(((int)(ms - btnT0) - 300) / 1000.0f, 0, 1);
      if (zeroHold >= 1) { fired = true; zeroHold = 0; Serial.printf("{\"k\":\"zero\",\"a\":\"%c\"}\n", AX[axis]); zeroSentMs = ms; zeroPendMs = ms; }
    }
  }
  if (!sw && btn) {
    btn = false; mutedUntil = ms + 150; releasedMs = ms;
    if (!fired && ms - btnT0 < 400) {
      if (f == F_Q && btnT0 - qMs < 700) {}                                // a question must be up long enough to be read
      else if (f == F_Q) { q++; qMs = ms; if (q >= NQ) { q = -1; Serial.println("{\"k\":\"plate\"}"); } }
      else if (f == F_DONE || f == F_FAIL) dismiss();
      else if (f == F_LOST) lostRun = false;
      else if (f == F_JOG && stepMode) endStep(ms);                    // in step mode a press is done
      else if (f == F_JOG && tDown) pressHeld = ms;                     // the finger is still on the glass: maybe a swipe that pressed; decide when it lifts
      else if (f == F_JOG) pickAxis((axis + 1) % 3, ms);   // a press is always next axis
    }
    zeroHold = 0; undoHold = 0; offHold = 0; resumeHold = 0;
  }
  if (f != F_JOG) stepMode = false;
  if (q >= 0 && ms - qMs > Q_MS) q = -1;   // questions left alone go away (drained on the rim first)
  if (stepIdx > maxStep()) stepIdx = maxStep();
  if (ms > undoUntil) undoUntil = 0;

  // a heartbeat so Swarf knows the dial is there
  static uint32_t pingMs = 0;
  if (ms - pingMs > 500) { pingMs = ms; Serial.println("{\"k\":\"ping\"}"); }

  // draw at most 30 times a second
  static uint32_t drawMs = 0;
  if (ms - drawMs >= 33) {
    drawMs = ms;
    draw(ms);
    // Not pushImageDMA: the frame lives in PSRAM and DMA reads PSRAM past the CPU cache, so the glass got
    // stale bytes (fragments on the glass while screenshots, read by the CPU, looked right). The sprite push
    // reads through the cache. ~26 ms a frame at 80 MHz.
    fb.pushSprite(0, 0);
  }
  // the USB-OTG port's write gives up when its buffer is full: keep writing until every byte is out (2 s with no progress = give up)
  if (shot) {
    shot = false; Serial.printf("SHOT 360 360\n");
    const uint8_t* p = (const uint8_t*)fb.getBuffer(); size_t left = 360 * 360 * 2; uint32_t t0 = millis();
    while (left && millis() - t0 < 2000) { size_t n = Serial.write(p, min(left, (size_t)4096)); if (n) { p += n; left -= n; t0 = millis(); } else delay(1); }
    Serial.flush();
  }
  leds(ms, face(ms));
}
