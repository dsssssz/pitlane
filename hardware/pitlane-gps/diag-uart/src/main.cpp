// PITLANE GPS — ДИАГНОСТИКА UART v2 «полная» (ESP32-C3 SuperMini). Без Wi-Fi/BLE. Основную прошивку не трогает.
// Цикл (~80 с):
//  1) СКАН ВСЕХ НОЖЕК SuperMini (GPIO0–8, 10, 20, 21; 9 = кнопка BOOT, 18/19 = USB):
//     уровни при подтяжке вниз/вверх, число фронтов, минимальная длительность импульса → оценка скорости.
//     Так видно, если провод GPS реально сидит не на 20, а на соседней ножке.
//  2) UART: RX/TX = 20/21, 21/20 и каждая «живая» ножка × 4800…921600 × обычный/инвертированный.
//     1,1 с слушаем, потом шлём UBX-MON-VER, UBX-CFG-PRT(опрос), UBX-SEC-UNIQID, $PUBX,00, $EIGPQ,RMC, $PMTK605,
//     затем «оживление порта» только в ОЗУ модуля (UBX-CFG-PRT + CFG-VALSET: UBX+NMEA на UART1) и снова MON-VER.
//     Разбор: NMEA (контрольная сумма), UBX (контрольная сумма), RTCM3 (CRC24Q), SiRF (A0 A2), доля бинарного мусора.
//  3) ВЕРДИКТ + «ЧТО ДЕЛАТЬ».
//  Кнопка BOOT (нажать один раз) → сброс GPS-модуля к заводским (UBX-CFG-CFG clear+load + CFG-RST) на всех
//  скоростях/пинах. Только по кнопке: обычный цикл ничего не сохраняет в модуль.
#include <Arduino.h>
#include "driver/gpio.h"
#include "soc/gpio_reg.h"

#ifndef PIN_A
#define PIN_A 20
#endif
#ifndef PIN_B
#define PIN_B 21
#endif
#define BTN 9

static const uint32_t BAUDS[] = {9600, 38400, 115200, 57600, 230400, 4800, 19200, 460800, 921600};
static const int NB = sizeof(BAUDS) / sizeof(BAUDS[0]);
static const int SCAN_PINS[] = {0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 20, 21};
static const int NSP = sizeof(SCAN_PINS) / sizeof(SCAN_PINS[0]);

static volatile bool g_resetReq = false;
static void IRAM_ATTR onBoot() { g_resetReq = true; }

// ---------------- результаты ----------------
struct Res {
  int rx, tx; uint32_t baud; bool inv;
  uint32_t bytes, nz, dollars, sync, nmeaOk, ubxOk, rtcmOk, sirf, binJunk;
  uint32_t postBytes, postNmea, postUbx, ack, nak;
  bool monver, nmeaReply, prtResp, uniq;
  char ver[96]; char prt[64]; char uid[24]; char talker[8];
  uint8_t first[120]; int firstN;
};
static const int MAXC = 4 * NB * 2;
static Res R[MAXC]; static int NR = 0;

struct PinScan { int pin; float hiDown, hiUp; uint32_t edges; uint32_t minW; uint32_t estBaud; int cls; };
static PinScan PS[NSP];

// ---------------- утилиты ----------------
static void ubxSend(HardwareSerial& s, uint8_t cls, uint8_t id, const uint8_t* pl, uint16_t len) {
  uint8_t h[6] = {0xB5, 0x62, cls, id, (uint8_t)(len & 0xFF), (uint8_t)(len >> 8)};
  uint8_t a = 0, b = 0;
  for (int i = 2; i < 6; i++) { a += h[i]; b += a; }
  for (int i = 0; i < len; i++) { a += pl[i]; b += a; }
  s.write(h, 6); if (len) s.write(pl, len); s.write(a); s.write(b);
}
static void nmeaSend(HardwareSerial& s, const char* body) {
  uint8_t cs = 0; for (const char* q = body; *q; q++) cs ^= (uint8_t)*q;
  char out[80]; snprintf(out, sizeof(out), "$%s*%02X\r\n", body, cs); s.print(out);
}
static void put32(uint8_t* p, uint32_t v) { p[0] = v; p[1] = v >> 8; p[2] = v >> 16; p[3] = v >> 24; }
static int hexv(char c) { if (c >= '0' && c <= '9') return c - '0'; if (c >= 'A' && c <= 'F') return c - 'A' + 10; if (c >= 'a' && c <= 'f') return c - 'a' + 10; return -1; }

// ---------------- парсеры ----------------
struct Nmea { char buf[100]; int n = -1; };
struct Ubx { uint8_t st = 0, cls, id; uint16_t len, i; uint8_t ca, cb; uint8_t pl[220]; };
struct Rtcm { uint8_t st = 0; uint16_t len, i; uint32_t crc; uint8_t got[3]; };

static uint32_t crc24q(uint32_t crc, uint8_t c) {
  crc ^= (uint32_t)c << 16;
  for (int i = 0; i < 8; i++) { crc <<= 1; if (crc & 0x1000000) crc ^= 0x1864CFB; }
  return crc & 0xFFFFFF;
}

static void feedNmea(Nmea& p, uint8_t c, Res& r, bool post) {
  if (c == '$') { p.n = 0; p.buf[p.n++] = '$'; return; }
  if (p.n < 0) return;
  if (c == '\r' || c == '\n') {
    p.buf[p.n] = 0;
    char* star = strrchr(p.buf, '*');
    if (star && star - p.buf > 1 && p.buf + p.n - star >= 3) {
      uint8_t cs = 0; for (char* q = p.buf + 1; q < star; q++) cs ^= (uint8_t)*q;
      int h = hexv(star[1]), l = hexv(star[2]);
      if (h >= 0 && l >= 0 && cs == (uint8_t)(h * 16 + l)) {
        r.nmeaOk++; if (post) r.postNmea++;
        if (!r.talker[0]) { strncpy(r.talker, p.buf, 6); r.talker[6] = 0; }
        if (post && (strstr(p.buf, "RMC,") || strstr(p.buf, "PMTK705") || strstr(p.buf, "PUBX,00"))) r.nmeaReply = true;
      }
    }
    p.n = -1; return;
  }
  if (c < 0x20 || c > 0x7e || p.n >= (int)sizeof(p.buf) - 1) { p.n = -1; return; }
  p.buf[p.n++] = (char)c;
}

static void onUbx(Ubx& u, Res& r) {
  if (u.cls == 0x05) { if (u.id == 0x01) r.ack++; else if (u.id == 0x00) r.nak++; }
  if (u.cls == 0x0A && u.id == 0x04 && u.len >= 40 && !r.monver) {
    r.monver = true;
    char sw[31], hw[11]; memcpy(sw, u.pl, 30); sw[30] = 0; memcpy(hw, u.pl + 30, 10); hw[10] = 0;
    char ext[64] = {0}; int el = 0;
    for (int k = 40; k + 30 <= u.len && k + 30 <= (int)sizeof(u.pl); k += 30) {
      const char* e = (const char*)(u.pl + k);
      if (!strncmp(e, "MOD=", 4) || !strncmp(e, "FWVER=", 6) || !strncmp(e, "PROTVER=", 8)) {
        char t[31]; memcpy(t, e, 30); t[30] = 0;
        el += snprintf(ext + el, sizeof(ext) - el, " %s", t); if (el >= (int)sizeof(ext)) break;
      }
    }
    snprintf(r.ver, sizeof(r.ver), "SW=%s HW=%s%s", sw, hw, ext);
  }
  if (u.cls == 0x06 && u.id == 0x00 && u.len == 20 && u.pl[0] == 1) {
    r.prtResp = true;
    uint32_t bd = u.pl[8] | u.pl[9] << 8 | u.pl[10] << 16 | (uint32_t)u.pl[11] << 24;
    uint16_t in = u.pl[12] | u.pl[13] << 8, out = u.pl[14] | u.pl[15] << 8;
    snprintf(r.prt, sizeof(r.prt), "UART1 %u бод, вход 0x%02X, выход 0x%02X%s", (unsigned)bd, in, out,
      (out & 1) ? "" : " (UBX на выходе ВЫКЛ!)");
  }
  if (u.cls == 0x27 && u.id == 0x03 && u.len >= 9) {
    r.uniq = true; int n = 0;
    for (int i = 4; i < u.len && i < 10; i++) n += snprintf(r.uid + n, sizeof(r.uid) - n, "%02X", u.pl[i]);
  }
}

static void feedUbx(Ubx& u, uint8_t c, Res& r, bool post) {
  switch (u.st) {
    case 0: if (c == 0xB5) u.st = 1; break;
    case 1: if (c == 0x62) { u.st = 2; r.sync++; } else u.st = (c == 0xB5) ? 1 : 0; break;
    case 2: u.cls = c; u.ca = c; u.cb = c; u.st = 3; break;
    case 3: u.id = c; u.ca += c; u.cb += u.ca; u.st = 4; break;
    case 4: u.len = c; u.ca += c; u.cb += u.ca; u.st = 5; break;
    case 5: u.len |= (uint16_t)c << 8; u.ca += c; u.cb += u.ca; u.i = 0; u.st = u.len > 1200 ? 0 : (u.len ? 6 : 7); break;
    case 6: if (u.i < sizeof(u.pl)) u.pl[u.i] = c; u.i++; u.ca += c; u.cb += u.ca; if (u.i >= u.len) u.st = 7; break;
    case 7: u.st = (c == u.ca) ? 8 : 0; break;
    case 8: u.st = 0; if (c == u.cb) { r.ubxOk++; if (post) r.postUbx++; onUbx(u, r); } break;
  }
}

static void feedRtcm(Rtcm& m, uint8_t c, Res& r) {
  switch (m.st) {
    case 0: if (c == 0xD3) { m.crc = crc24q(0, c); m.st = 1; } break;
    case 1: if (c & 0xFC) { m.st = 0; break; } m.len = (c & 3) << 8; m.crc = crc24q(m.crc, c); m.st = 2; break;
    case 2: m.len |= c; m.crc = crc24q(m.crc, c); m.i = 0; m.st = (m.len == 0 || m.len > 1023) ? 0 : 3; break;
    case 3: m.crc = crc24q(m.crc, c); if (++m.i >= m.len) { m.i = 0; m.st = 4; } break;
    case 4: m.got[m.i++] = c; if (m.i == 3) { uint32_t g = (uint32_t)m.got[0] << 16 | m.got[1] << 8 | m.got[2]; if (g == m.crc) r.rtcmOk++; m.st = 0; } break;
  }
}

// ---------------- 1. скан всех ножек ----------------
static const char* clsText(int c) {
  switch (c) {
    case 0: return "СИГНАЛ ЕСТЬ";
    case 1: return "HIGH (кто-то держит — подключено, тишина)";
    case 2: return "висит (ничего не подключено)";
    case 3: return "LOW (прижата к земле)";
    default: return "неопределённо";
  }
}
static int classify(const PinScan& p) {
  if (p.edges > 20) return 0;
  if (p.hiDown > 90 && p.hiUp > 90) return 1;
  if (p.hiDown < 10 && p.hiUp < 10) return 3;
  if (p.hiDown < 10 && p.hiUp > 90) return 2;
  return 4;
}
static uint32_t snapBaud(uint32_t est) {
  static const uint32_t S[] = {4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600};
  for (uint32_t b : S) if (est > b * 0.88 && est < b * 1.12) return b;
  return 0;
}

static void scanPhase(gpio_pull_mode_t pull, uint32_t ms, bool measure) {
  uint32_t mask = 0;
  for (int i = 0; i < NSP; i++) {
    gpio_num_t g = (gpio_num_t)SCAN_PINS[i];
    gpio_reset_pin(g); gpio_set_direction(g, GPIO_MODE_INPUT); gpio_set_pull_mode(g, pull);
    mask |= 1u << SCAN_PINS[i];
  }
  delay(20);
  static uint32_t widths[NSP][96]; static uint16_t nw[NSP];
  uint32_t hi[NSP] = {0}, lastT[NSP], n = 0; bool seen[NSP] = {false};
  memset(nw, 0, sizeof(nw));
  uint32_t last = REG_READ(GPIO_IN_REG) & mask;
  uint32_t t0 = ESP.getCycleCount(); for (int i = 0; i < NSP; i++) lastT[i] = t0;
  const uint32_t dur = ms * (ESP.getCpuFreqMHz() * 1000u);
  uint32_t now = t0;
  while ((now = ESP.getCycleCount()) - t0 < dur) {
    uint32_t v = REG_READ(GPIO_IN_REG) & mask, ch = v ^ last;
    if (ch) {
      for (int i = 0; i < NSP; i++) if (ch & (1u << SCAN_PINS[i])) {
        PS[i].edges++;
        if (measure && seen[i] && nw[i] < 96) widths[i][nw[i]++] = now - lastT[i];
        seen[i] = true;
        lastT[i] = now;
      }
      last = v;
    }
    if ((n++ & 63) == 0) for (int i = 0; i < NSP; i++) hi[i] += (v >> SCAN_PINS[i]) & 1;
  }
  uint32_t samples = (n + 63) / 64;
  for (int i = 0; i < NSP; i++) {
    float h = samples ? 100.0f * hi[i] / samples : 0;
    if (pull == GPIO_PULLDOWN_ONLY) PS[i].hiDown = h; else PS[i].hiUp = h;
    if (measure && nw[i] >= 8) {
      // длительность бита = самый короткий «кластер» импульсов (≥3 похожих), отбрасываем одиночные иголки
      uint32_t* w = widths[i]; int k = nw[i];
      for (int a = 1; a < k; a++) { uint32_t x = w[a]; int b = a - 1; while (b >= 0 && w[b] > x) { w[b + 1] = w[b]; b--; } w[b + 1] = x; }
      for (int a = 0; a + 2 < k; a++) {
        if (w[a] > 40 && w[a + 2] < w[a] * 1.25f) { PS[i].minW = w[a]; break; }
      }
      if (PS[i].minW) PS[i].estBaud = (uint32_t)((uint64_t)ESP.getCpuFreqMHz() * 1000000ull / PS[i].minW);
    }
  }
}

static void scanPins() {
  for (int i = 0; i < NSP; i++) { PS[i] = PinScan(); PS[i].pin = SCAN_PINS[i]; }
  scanPhase(GPIO_PULLDOWN_ONLY, 1500, true);
  scanPhase(GPIO_PULLUP_ONLY, 1200, false);
  for (int i = 0; i < NSP; i++) {
    gpio_set_pull_mode((gpio_num_t)SCAN_PINS[i], GPIO_FLOATING);
    PS[i].cls = classify(PS[i]);
  }
  Serial.println("---- 1. СКАН НОЖЕК (вниз/вверх = % времени в HIGH при подтяжке к земле / к питанию) ----");
  for (int i = 0; i < NSP; i++) {
    const PinScan& p = PS[i];
    char est[48] = "";
    if (p.estBaud) { uint32_t s = snapBaud(p.estBaud); snprintf(est, sizeof(est), ", импульс %.1f мкс ≈ %u бод%s", p.minW / (float)ESP.getCpuFreqMHz(), (unsigned)(s ? s : p.estBaud), s ? "" : "?"); }
    const char* note = p.pin == PIN_A ? "  <- ждём TX GPS (жёлтый)" : p.pin == PIN_B ? "  <- ждём RX GPS (синий)" : p.pin == 8 ? "  (синий LED платы)" : (p.pin == 2 ? "  (strap)" : "");
    Serial.printf("  GPIO%-2d вниз %3.0f%% вверх %3.0f%% фронтов %5u%s => %s%s\n", p.pin, p.hiDown, p.hiUp, (unsigned)p.edges, est, clsText(p.cls), note);
  }
}

// ---------------- 2. UART ----------------
static void runCombo(Res& r) {
  HardwareSerial& s = Serial1;
  s.end();
  s.setRxBufferSize(8192);
  s.begin(r.baud, SERIAL_8N1, r.rx, r.tx, r.inv);
  delay(20);
  while (s.available()) s.read();
  Nmea np; Ubx up; Rtcm rp;
  uint32_t t0 = millis(); int stage = 0;
  while (true) {
    uint32_t el = millis() - t0;
    if (stage == 0 && el >= 1100) {
      ubxSend(s, 0x0A, 0x04, nullptr, 0);              // MON-VER
      uint8_t port = 1; ubxSend(s, 0x06, 0x00, &port, 1); // CFG-PRT опрос UART1
      ubxSend(s, 0x27, 0x03, nullptr, 0);              // SEC-UNIQID
      nmeaSend(s, "PUBX,00"); nmeaSend(s, "EIGPQ,RMC"); nmeaSend(s, "PMTK605");
      s.flush(); stage = 1;
    }
    if (stage == 1 && el >= 1450) {
      // «оживление» порта — ТОЛЬКО в ОЗУ модуля, пропадает при выключении
      uint8_t prt[20] = {0}; prt[0] = 1; put32(prt + 4, 0x000008D0); put32(prt + 8, r.baud);
      prt[12] = 0x07; prt[14] = 0x03;
      ubxSend(s, 0x06, 0x00, prt, 20);
      uint8_t vs[4 + 4 * 5] = {0x00, 0x01, 0, 0}; int k = 4;              // VALSET, слой RAM (M9/M10)
      const uint32_t keys[4] = {0x10740001, 0x10740002, 0x10730001, 0x10730002};
      for (uint32_t key : keys) { put32(vs + k, key); vs[k + 4] = 1; k += 5; }
      ubxSend(s, 0x06, 0x8A, vs, k);
      s.flush(); stage = 2;
    }
    if (stage == 2 && el >= 1600) { ubxSend(s, 0x0A, 0x04, nullptr, 0); s.flush(); stage = 3; }
    if (el >= 2000) break;
    while (s.available()) {
      uint8_t c = (uint8_t)s.read();
      r.bytes++; if (stage) r.postBytes++;
      if (c != 0x00 && c != 0xFF) r.nz++;
      if (c == '$') r.dollars++;
      if ((c < 0x20 && c != '\r' && c != '\n') || c > 0x7E) r.binJunk++;
      if (r.firstN < (int)sizeof(r.first)) r.first[r.firstN++] = c;
      static uint8_t prev = 0; if (prev == 0xA0 && c == 0xA2) r.sirf++; prev = c;
      feedNmea(np, c, r, stage); feedUbx(up, c, r, stage); feedRtcm(rp, c, r);
    }
    delay(1);
  }
  s.end();
}

static void printCombo(const Res& r, bool full) {
  Serial.printf("  RX=%-2d TX=%-2d %6u%s: байт %u (не 00/FF %u), '$' %u, B5 62 %u | NMEA %u UBX %u RTCM %u SiRF %u бинарн %u | ACK %u NAK %u%s%s\n",
    r.rx, r.tx, (unsigned)r.baud, r.inv ? " ИНВ" : "    ", (unsigned)r.bytes, (unsigned)r.nz, (unsigned)r.dollars, (unsigned)r.sync,
    (unsigned)r.nmeaOk, (unsigned)r.ubxOk, (unsigned)r.rtcmOk, (unsigned)r.sirf, (unsigned)r.binJunk, (unsigned)r.ack, (unsigned)r.nak,
    r.talker[0] ? " | первая " : "", r.talker);
  if (!full) return;
  Serial.printf("      после запросов: байт %u, MON-VER: %s, NMEA-ответ: %s, CFG-PRT: %s\n",
    (unsigned)r.postBytes, r.monver ? "ДА" : "нет", r.nmeaReply ? "да" : "нет", r.prtResp ? r.prt : "нет");
  if (r.monver) Serial.printf("      МОДУЛЬ: %s\n", r.ver);
  if (r.uniq) Serial.printf("      ID чипа (SEC-UNIQID): %s\n", r.uid);
  if (r.firstN) {
    char a[sizeof(r.first) + 1];
    for (int i = 0; i < r.firstN; i++) { uint8_t c = r.first[i]; a[i] = (c >= 0x20 && c <= 0x7e) ? (char)c : '.'; }
    a[r.firstN] = 0;
    Serial.printf("      ASCII: %s\n      HEX:  ", a);
    for (int i = 0; i < r.firstN && i < 32; i++) Serial.printf(" %02X", r.first[i]);
    Serial.println();
  }
}

// ---------------- сброс модуля по BOOT ----------------
static void factoryReset() {
  Serial.println("\n#### BOOT: СБРОС GPS-МОДУЛЯ К ЗАВОДСКИМ (UBX-CFG-CFG clear+load, затем CFG-RST) ####");
  uint8_t cfg[13] = {0}; put32(cfg, 0x00001F1F); put32(cfg + 4, 0); put32(cfg + 8, 0x00001F1F); cfg[12] = 0x17;
  uint8_t rst[4] = {0xFF, 0xFF, 0x00, 0x00}; // холодный старт, аппаратный сброс
  for (int sw = 0; sw < 2; sw++) for (int b = 0; b < NB; b++) for (int inv = 0; inv < 2; inv++) {
    int rx = sw ? PIN_B : PIN_A, tx = sw ? PIN_A : PIN_B;
    Serial1.end(); Serial1.begin(BAUDS[b], SERIAL_8N1, rx, tx, inv);
    ubxSend(Serial1, 0x06, 0x09, cfg, 13); Serial1.flush(); delay(30);
    ubxSend(Serial1, 0x06, 0x04, rst, 4); Serial1.flush(); delay(10);
  }
  Serial1.end();
  Serial.println("#### отправлено на всех скоростях. Модуль после сброса: 9600 бод, NMEA+UBX. Через 2 с — новый цикл. ####");
  delay(2000);
  g_resetReq = false;
}

// ---------------- 3. вердикт ----------------
static void verdict() {
  int best = -1; uint32_t bv = 0; int most = -1; uint32_t mb = 0; int mon = -1, ack = -1;
  for (int i = 0; i < NR; i++) {
    uint32_t v = R[i].nmeaOk + R[i].ubxOk + R[i].rtcmOk;
    if (v > bv || (v == bv && v && best >= 0 && !R[i].inv && R[best].inv)) { bv = v; best = i; }
    if (R[i].nz > mb) { mb = R[i].nz; most = i; }  // 0x00/0xFF не считаем: это «break» на пустой линии
    if (R[i].monver && mon < 0) mon = i;
    if ((R[i].ack || R[i].nak) && ack < 0) ack = i;
  }
  int activeOther = -1;
  for (int i = 0; i < NSP; i++) if (PS[i].cls == 0 && PS[i].pin != PIN_A && PS[i].pin != PIN_B && PS[i].pin != 8) { activeOther = i; break; }
  const PinScan* pa = nullptr; const PinScan* pb = nullptr;
  for (int i = 0; i < NSP; i++) { if (PS[i].pin == PIN_A) pa = &PS[i]; if (PS[i].pin == PIN_B) pb = &PS[i]; }

  Serial.println("==================================================================");
  if (best >= 0) {
    const Res& r = R[best];
    char proto[24]; snprintf(proto, sizeof(proto), "%s%s%s", r.nmeaOk ? "NMEA " : "", r.ubxOk ? "UBX " : "", r.rtcmOk ? "RTCM " : "");
    Serial.printf("ВЕРДИКТ: модуль шлёт %sна %u бод%s, пины RX=%d TX=%d; на UBX-запрос %s\n", proto, (unsigned)r.baud,
      r.inv ? " (ИНВЕРТИРОВАННЫЙ сигнал!)" : "", r.rx, r.tx, mon >= 0 ? "ОТВЕТИЛ" : (ack >= 0 ? "ответил ACK/NAK" : "НЕ ответил"));
    if (mon >= 0) {
      Serial.printf("МОДУЛЬ: %s%s%s\n", R[mon].ver, R[mon].uniq ? " | ID " : "", R[mon].uid);
      if (r.rx != PIN_A) Serial.printf("ЧТО ДЕЛАТЬ: модуль живой, но TX GPS сидит на GPIO%d — перепаяй жёлтый на 20, синий на 21 и прошей «комплект».\n", r.rx);
      else Serial.println("ЧТО ДЕЛАТЬ: модуль живой и слушает — прошей обычный «комплект» (с «стереть устройство»). Если там снова 0 Hz — пришли ЭТОТ лог.");
    } else if (r.inv) {
      Serial.println("ЧТО ДЕЛАТЬ: сигнал перевёрнут — на плате GPS стоит инвертор/RS-232. Нужен другой модуль или подключение к TX самого чипа, мимо преобразователя.");
    } else if (r.rx != PIN_A) {
      Serial.printf("ЧТО ДЕЛАТЬ: TX GPS реально на GPIO%d — перепаяй жёлтый провод на ножку 20.\n", r.rx);
    } else {
      Serial.println("ЧТО ДЕЛАТЬ: модуль говорит, но не слушает. 1) Синий провод (RX GPS ← GPIO21) не доходит — пропаяй его на ОБОИХ концах. 2) Если не помогло — это не u-blox (клон, напр. MTK/AT6558): тогда нужна прошивка с NMEA, напиши.");
    }
    if (pb && pb->cls == 2) Serial.println("ВНИМАНИЕ: GPIO21 «висит» — похоже, синий провод не соединён с RX модуля.");
  } else if (mb > 20) {
    const Res& r = R[most];
    Serial.printf("ВЕРДИКТ: байты есть (макс %u на %u бод%s, RX=%d), но ни одной целой NMEA/UBX/RTCM-строки — мусор\n",
      (unsigned)mb, (unsigned)r.baud, r.inv ? " ИНВ" : "", r.rx);
    Serial.println("ЧТО ДЕЛАТЬ: плохой контакт или помехи: пропаяй жёлтый провод и G, провода короче 10 см, не скручивай с питанием. Пришли лог — по HEX определю протокол.");
  } else if (activeOther >= 0) {
    const PinScan& p = PS[activeOther]; uint32_t s = snapBaud(p.estBaud);
    Serial.printf("ВЕРДИКТ: на 20/21 тишина, но СИГНАЛ ЕСТЬ на GPIO%d (≈%u бод) — жёлтый провод припаян не к той ножке\n", p.pin, (unsigned)(s ? s : p.estBaud));
    Serial.printf("ЧТО ДЕЛАТЬ: перепаяй провод с GPIO%d на ножку 20.\n", p.pin);
  } else {
    int c20 = pa ? pa->cls : 4;
    if (c20 == 1)      Serial.printf("ВЕРДИКТ: от модуля 0 байт на всех скоростях, линия %d в HIGH (провод подключён), но модуль молчит — модуль не передаёт\n", PIN_A);
    else if (c20 == 2) Serial.printf("ВЕРДИКТ: от модуля 0 байт, линия %d ВИСИТ (никто не держит) — нет контакта жёлтого провода с TX модуля, или TX модуля мёртв\n", PIN_A);
    else if (c20 == 3) Serial.printf("ВЕРДИКТ: от модуля 0 байт, линия %d прижата к LOW — замыкание на землю или модуль без питания\n", PIN_A);
    else if (c20 == 0) Serial.printf("ВЕРДИКТ: на линии %d есть фронты, но UART ничего не принял — наводка/не UART-сигнал\n", PIN_A);
    else               Serial.printf("ВЕРДИКТ: от модуля 0 байт, уровень линии %d неопределённый — плохой контакт\n", PIN_A);
    if (c20 == 1) Serial.println("ЧТО ДЕЛАТЬ: 1) убедись, что жёлтый идёт на контакт TX GPS-платы (не PPS/RX); 2) нажми BOOT на ESP — сброс модуля к заводским, дождись следующего цикла; 3) если опять 0 — модуль неисправен, нужен другой.");
    else if (c20 == 3) Serial.println("ЧТО ДЕЛАТЬ: проверь, не слиплись ли TX и G на GPS-плате/ESP; убедись, что красный идёт на VCC GPS.");
    else Serial.println("ЧТО ДЕЛАТЬ: жёлтый провод не соединяет TX GPS-платы с ножкой 20: перепаяй оба конца с флюсом. Общий G обязателен. Затем нажми BOOT (сброс модуля) и смотри следующий цикл.");
  }
  Serial.println("Кнопка BOOT на ESP = сброс GPS-модуля к заводским (безопасно, только если не работает).");
  Serial.println("==================================================================");
}

void setup() {
  Serial.begin(115200);
  uint32_t t = millis(); while (!Serial && millis() - t < 3000) delay(10);
  delay(500);
  pinMode(BTN, INPUT_PULLUP);
  attachInterrupt(BTN, onBoot, FALLING);
}

static bool addCombo(int rx, int tx, uint32_t baud, bool inv) {
  if (NR >= MAXC) return false;
  Res& r = R[NR++]; memset(&r, 0, sizeof(r)); r.rx = rx; r.tx = tx; r.baud = baud; r.inv = inv;
  return true;
}

void loop() {
  static uint32_t cycle = 0; cycle++;
  if (g_resetReq) factoryReset();
  Serial.printf("\n########## PITLANE ДИАГНОСТИКА UART v2, цикл %u (~80 с) ##########\n", (unsigned)cycle);
  Serial.printf("по схеме: GPS TX (жёлтый) -> GPIO%d, GPS RX (синий) -> GPIO%d, G -> G, VCC -> 5V/3V3\n", PIN_A, PIN_B);
  Serial1.end();
  scanPins();

  NR = 0;
  int rxs[4][2] = {{PIN_A, PIN_B}, {PIN_B, PIN_A}}; int nrx = 2;
  for (int i = 0; i < NSP && nrx < 4; i++)
    if (PS[i].cls == 0 && PS[i].pin != PIN_A && PS[i].pin != PIN_B && PS[i].pin != 8) { rxs[nrx][0] = PS[i].pin; rxs[nrx][1] = PIN_B; nrx++; }
  for (int p = 0; p < nrx; p++) for (int inv = 0; inv < 2; inv++) for (int b = 0; b < NB; b++) addCombo(rxs[p][0], rxs[p][1], BAUDS[b], inv);

  Serial.printf("---- 2. UART: %d вариантов (пины × скорость × обычный/инверт.), по 2 с ----\n", NR);
  for (int i = 0; i < NR; i++) {
    if (g_resetReq) { Serial.println("  (BOOT нажата — сброс модуля после этого цикла)"); }
    runCombo(R[i]);
    Res& r = R[i];
    printCombo(r, r.nz > 0 || r.ack || r.nak);
  }
  verdict();
  Serial.println("следующий цикл через 3 с");
  delay(3000);
}
