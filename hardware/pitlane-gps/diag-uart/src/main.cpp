// PITLANE GPS — ДИАГНОСТИКА UART (ESP32-C3 SuperMini).
// Ничего не настраивает в модуле. Цикл ~30 с:
//  1) уровни линий GPIO20/21 (без подтяжки / вниз / вверх) и число фронтов;
//  2) RX=20,TX=21 и наоборот × 9600/38400/115200/57600/230400: 2 с слушаем, потом шлём
//     UBX-MON-VER и NMEA-запросы и ещё 0,8 с ждём ответ; печатаем байты/‘$’/B5 62/ASCII/HEX;
//  3) одна строка «ВЕРДИКТ: …» + подсказка.
#include <Arduino.h>
#include "driver/gpio.h"

#ifndef PIN_A
#define PIN_A 20
#endif
#ifndef PIN_B
#define PIN_B 21
#endif

static const uint32_t BAUDS[] = {9600, 38400, 115200, 57600, 230400};
static const int NB = sizeof(BAUDS) / sizeof(BAUDS[0]);

struct Res {
  int rx, tx; uint32_t baud;
  uint32_t bytes = 0, dollars = 0, sync = 0, nmeaOk = 0, ubxOk = 0;
  uint32_t postBytes = 0, postNmea = 0, postUbx = 0;
  bool monver = false, nmeaReply = false;
  char ver[80] = {0};
  char talker[8] = {0};
  uint8_t first[120]; int firstN = 0;
};
static Res R[2 * NB];

struct Line { int pin; float hi[3]; uint32_t edges[3]; };
static Line L[2];

// ---------- парсеры ----------
struct Nmea { char buf[100]; int n = -1; };
struct Ubx { uint8_t st = 0, cls, id; uint16_t len, i; uint8_t ca, cb; uint8_t pl[200]; };

static int hexv(char c) { if (c >= '0' && c <= '9') return c - '0'; if (c >= 'A' && c <= 'F') return c - 'A' + 10; if (c >= 'a' && c <= 'f') return c - 'a' + 10; return -1; }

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
        if (post && (strstr(p.buf, "RMC,") || strstr(p.buf, "PMTK705") || strstr(p.buf, "PUBX"))) r.nmeaReply = true;
      }
    }
    p.n = -1; return;
  }
  if (c < 0x20 || c > 0x7e || p.n >= (int)sizeof(p.buf) - 1) { p.n = -1; return; }
  p.buf[p.n++] = (char)c;
}

static void feedUbx(Ubx& u, uint8_t c, Res& r, bool post) {
  switch (u.st) {
    case 0: if (c == 0xB5) u.st = 1; break;
    case 1: if (c == 0x62) { u.st = 2; r.sync++; } else u.st = (c == 0xB5) ? 1 : 0; break;
    case 2: u.cls = c; u.ca = c; u.cb = u.ca; u.st = 3; break;
    case 3: u.id = c; u.ca += c; u.cb += u.ca; u.st = 4; break;
    case 4: u.len = c; u.ca += c; u.cb += u.ca; u.st = 5; break;
    case 5: u.len |= (uint16_t)c << 8; u.ca += c; u.cb += u.ca; u.i = 0; u.st = u.len > 1000 ? 0 : (u.len ? 6 : 7); break;
    case 6: if (u.i < sizeof(u.pl)) u.pl[u.i] = c; u.i++; u.ca += c; u.cb += u.ca; if (u.i >= u.len) u.st = 7; break;
    case 7: u.st = (c == u.ca) ? 8 : 0; break;
    case 8:
      u.st = 0;
      if (c == u.cb) {
        r.ubxOk++; if (post) r.postUbx++;
        if (u.cls == 0x0A && u.id == 0x04 && u.len >= 40) {
          r.monver = true;
          char sw[31], hw[11]; memcpy(sw, u.pl, 30); sw[30] = 0; memcpy(hw, u.pl + 30, 10); hw[10] = 0;
          char mod[31] = {0};
          for (int k = 40; k + 30 <= u.len && k + 30 <= (int)sizeof(u.pl); k += 30) {
            if (!memcmp(u.pl + k, "MOD=", 4)) { memcpy(mod, u.pl + k, 30); mod[30] = 0; }
          }
          snprintf(r.ver, sizeof(r.ver), "sw=%s hw=%s %s", sw, hw, mod);
        }
      }
      break;
  }
}

static void sendNmea(HardwareSerial& s, const char* body) {
  uint8_t cs = 0; for (const char* q = body; *q; q++) cs ^= (uint8_t)*q;
  char out[64]; snprintf(out, sizeof(out), "$%s*%02X\r\n", body, cs);
  s.print(out);
}

// ---------- проверка линий ----------
static void probeLine(Line& ln) {
  const gpio_pull_mode_t modes[3] = {GPIO_FLOATING, GPIO_PULLDOWN_ONLY, GPIO_PULLUP_ONLY};
  gpio_reset_pin((gpio_num_t)ln.pin);
  gpio_set_direction((gpio_num_t)ln.pin, GPIO_MODE_INPUT);
  for (int m = 0; m < 3; m++) {
    gpio_set_pull_mode((gpio_num_t)ln.pin, modes[m]);
    delay(20);
    uint32_t t0 = micros(), hi = 0, n = 0, edges = 0;
    int last = gpio_get_level((gpio_num_t)ln.pin);
    while (micros() - t0 < 330000) {
      int v = gpio_get_level((gpio_num_t)ln.pin);
      if (v != last) { edges++; last = v; }
      hi += v; n++;
    }
    ln.hi[m] = n ? 100.0f * hi / n : 0; ln.edges[m] = edges;
  }
  gpio_set_pull_mode((gpio_num_t)ln.pin, GPIO_FLOATING);
}

// Классификация линии: 0 сигнал есть, 1 HIGH (кто-то держит), 2 висит (не подключена), 3 прижата к LOW, 4 непонятно
static int classify(const Line& ln) {
  uint32_t e = ln.edges[0] + ln.edges[1] + ln.edges[2];
  if (e > 20) return 0;
  bool pdHigh = ln.hi[1] > 90, puLow = ln.hi[2] < 10, pdLow = ln.hi[1] < 10, puHigh = ln.hi[2] > 90;
  if (pdHigh && puHigh) return 1;
  if (pdLow && puLow) return 3;
  if (pdLow && puHigh) return 2;
  return 4;
}
static const char* clsText(int c) {
  switch (c) {
    case 0: return "ЕСТЬ СИГНАЛ (фронты есть — по линии что-то передаётся)";
    case 1: return "HIGH даже при подтяжке вниз — провод подключён, линию держит модуль (UART в покое = HIGH)";
    case 2: return "ВИСИТ — уровень следует за подтяжкой, линию никто не держит: нет контакта / модуль не подключён к этой ножке";
    case 3: return "LOW даже при подтяжке вверх — линия прижата к земле (замыкание на G или модуль без питания)";
    default: return "НЕОПРЕДЕЛЁННО (слабый/плавающий уровень — плохой контакт?)";
  }
}

// ---------- один комбо ----------
static void runCombo(Res& r) {
  HardwareSerial& s = Serial1;
  s.end();
  s.setRxBufferSize(4096);
  s.begin(r.baud, SERIAL_8N1, r.rx, r.tx);
  delay(30);
  while (s.available()) s.read();
  Nmea np; Ubx up;
  uint32_t t0 = millis();
  bool polled = false;
  while (true) {
    uint32_t el = millis() - t0;
    if (!polled && el >= 2000) {
      static const uint8_t monver[] = {0xB5, 0x62, 0x0A, 0x04, 0x00, 0x00, 0x0E, 0x34};
      s.write(monver, sizeof(monver));
      sendNmea(s, "EIGPQ,RMC");   // стандартный NMEA-опрос (u-blox и др.)
      sendNmea(s, "PMTK605");     // запрос версии у MTK-клонов
      s.flush();
      polled = true;
    }
    if (el >= 2800) break;
    while (s.available()) {
      uint8_t c = (uint8_t)s.read();
      r.bytes++; if (polled) r.postBytes++;
      if (c == '$') r.dollars++;
      if (r.firstN < (int)sizeof(r.first)) r.first[r.firstN++] = c;
      feedNmea(np, c, r, polled);
      feedUbx(up, c, r, polled);
    }
    delay(1);
  }
  s.end();
}

static void printCombo(const Res& r) {
  Serial.printf("[diag] RX=%d TX=%d %6u бод: байт %u, '$' %u, B5 62 %u | целых NMEA %u, UBX %u%s%s\n",
    r.rx, r.tx, (unsigned)r.baud, (unsigned)r.bytes, (unsigned)r.dollars, (unsigned)r.sync,
    (unsigned)r.nmeaOk, (unsigned)r.ubxOk, r.talker[0] ? ", первая: " : "", r.talker);
  Serial.printf("        после запроса (MON-VER + NMEA): байт %u, ответ UBX MON-VER: %s, NMEA-ответ: %s\n",
    (unsigned)r.postBytes, r.monver ? "ДА" : "нет", r.nmeaReply ? "да" : "нет");
  if (r.monver) Serial.printf("        модуль u-blox: %s\n", r.ver);
  if (r.firstN) {
    char a[sizeof(r.first) + 1];
    for (int i = 0; i < r.firstN; i++) { uint8_t c = r.first[i]; a[i] = (c >= 0x20 && c <= 0x7e) ? (char)c : '.'; }
    a[r.firstN] = 0;
    Serial.printf("        ASCII: %s\n", a);
    Serial.print("        HEX:  ");
    for (int i = 0; i < r.firstN && i < 32; i++) Serial.printf(" %02X", r.first[i]);
    Serial.println();
  }
}

static void verdict() {
  int best = -1; uint32_t bv = 0; int mostBytes = -1; uint32_t mb = 0; int mon = -1;
  for (int i = 0; i < 2 * NB; i++) {
    uint32_t v = R[i].nmeaOk + R[i].ubxOk;
    if (v > bv) { bv = v; best = i; }
    if (R[i].bytes > mb) { mb = R[i].bytes; mostBytes = i; }
    if (R[i].monver && mon < 0) mon = i;
  }
  Serial.println("==================================================================");
  if (best >= 0) {
    const Res& r = R[best];
    const char* proto = (r.nmeaOk && r.ubxOk) ? "NMEA+UBX" : (r.nmeaOk ? "NMEA" : "UBX");
    Serial.printf("ВЕРДИКТ: модуль шлёт %s на %u, пины RX=%d TX=%d%s; на UBX-запрос %s\n",
      proto, (unsigned)r.baud, r.rx, r.tx,
      r.rx == PIN_A ? "" : " (жёлтый/синий перепутаны относительно прошивки)",
      mon >= 0 ? "ОТВЕТИЛ" : "НЕ ответил");
    if (mon >= 0) Serial.printf("ПОДСКАЗКА: u-blox на связи (%s) — основная прошивка должна его видеть; если нет — пришли этот лог.\n", R[mon].ver);
    else Serial.println("ПОДСКАЗКА: модуль говорит, но не слушает: либо это не u-blox (клон), либо не доходит провод на RX модуля (синий, GPIO21). Пропаяй синий провод на RX GPS-платы.");
  } else if (mb > 20) {
    const Res& r = R[mostBytes];
    Serial.printf("ВЕРДИКТ: байты от модуля есть (макс %u на %u, RX=%d), но ни одной целой NMEA/UBX-строки — мусор: плохой контакт, помехи или нестандартная скорость\n",
      (unsigned)mb, (unsigned)r.baud, r.rx);
    Serial.println("ПОДСКАЗКА: пропаяй жёлтый провод и общий G, укороти провода.");
  } else {
    int c20 = classify(L[0]);
    if (c20 == 1)
      Serial.printf("ВЕРДИКТ: от модуля 0 байт, линия %d в HIGH (провод подключён), но модуль молчит — модуль не передаёт\n", PIN_A);
    else if (c20 == 2)
      Serial.printf("ВЕРДИКТ: от модуля 0 байт, линия %d висит (никто не держит) — нет контакта жёлтого провода с TX модуля, или TX модуля мёртв\n", PIN_A);
    else if (c20 == 3)
      Serial.printf("ВЕРДИКТ: от модуля 0 байт, линия %d прижата к LOW — замыкание на землю или модуль без питания\n", PIN_A);
    else if (c20 == 0)
      Serial.printf("ВЕРДИКТ: на линии %d есть фронты, но UART не принял ни байта — сигнал не UART (инверсия/наводка) или очень плохой контакт\n", PIN_A);
    else
      Serial.printf("ВЕРДИКТ: от модуля 0 байт, уровень линии %d неопределённый — плохой контакт\n", PIN_A);
    if (c20 == 1) Serial.println("ПОДСКАЗКА: питание и провод есть, но чип GPS не шлёт данные: проверь, что провод идёт именно на TX GPS-платы, а не на PPS/RX; если да — модуль неисправен или прошит в другой интерфейс.");
    else Serial.println("ПОДСКАЗКА: проверь, что жёлтый провод припаян к контакту TX на GPS-плате и к ножке 20 на ESP; общий G обязателен.");
  }
  Serial.println("==================================================================");
}

void setup() {
  Serial.begin(115200);
  uint32_t t = millis(); while (!Serial && millis() - t < 3000) delay(10);
  delay(500);
}

void loop() {
  static uint32_t cycle = 0;
  cycle++;
  Serial.printf("\n########## PITLANE ДИАГНОСТИКА UART, цикл %u ##########\n", (unsigned)cycle);
  Serial.printf("[diag] по схеме: GPS TX (жёлтый) -> GPIO%d, GPS RX (синий) -> GPIO%d\n", PIN_A, PIN_B);

  Serial1.end();
  L[0].pin = PIN_A; L[1].pin = PIN_B;
  for (auto& ln : L) {
    probeLine(ln);
    Serial.printf("[линия] GPIO%d: без подтяжки HIGH %3.0f%% фронтов %u | подтяжка вниз HIGH %3.0f%% фронтов %u | подтяжка вверх HIGH %3.0f%% фронтов %u\n",
      ln.pin, ln.hi[0], (unsigned)ln.edges[0], ln.hi[1], (unsigned)ln.edges[1], ln.hi[2], (unsigned)ln.edges[2]);
    Serial.printf("        => %s\n", clsText(classify(ln)));
  }

  int k = 0;
  for (int sw = 0; sw < 2; sw++) {
    for (int b = 0; b < NB; b++, k++) {
      R[k] = Res();
      R[k].rx = sw ? PIN_B : PIN_A; R[k].tx = sw ? PIN_A : PIN_B; R[k].baud = BAUDS[b];
      runCombo(R[k]);
      printCombo(R[k]);
    }
  }
  verdict();
  Serial.println("[diag] следующий цикл через 3 с");
  delay(3000);
}
