// センサースティック v0.1（ESP32-C3-MINI-1）のファームウェア。
// ピンは PlanterAI-files/stake/scripts/circuit.py の割り当て。
#include <HTTPClient.h>
#include <NetworkClientSecure.h>
#include <WiFi.h>
#include <Wire.h>
#include <esp_task_wdt.h>

#include "secrets.h"

constexpr int PIN_MOIST_SENSE = 0;
constexpr int PIN_EC_SENSE = 1;
constexpr int PIN_PWR_EN = 2;
constexpr int PIN_NTC_SENSE = 3;
constexpr int PIN_SDA = 4;
constexpr int PIN_EC_A = 5;
constexpr int PIN_EC_B = 6;
constexpr int PIN_SCL = 7;
constexpr int PIN_MOIST_DRV = 10;

constexpr uint8_t SHT40_ADDR = 0x44;
constexpr uint8_t VEML7700_ADDR = 0x10;

// サーバーは soil_adc を SEN0193 の目盛り（_shared/config.ts の SOIL_CALIBRATION）で読むので、
// この基板の電圧をその目盛りに直して送る
constexpr int SERVER_AIR_ADC = 2845;
constexpr int SERVER_WATER_ADC = 1490;
// 水は先端 2〜3 cm だけを浸した仮の値
constexpr int MOIST_AIR_MV = 2917;
constexpr int MOIST_WATER_MV = 1971;
// これより低いのは土の湿りではなく回路の故障
constexpr int MOIST_FAULT_MV = 500;

// これより高いのは NTC の断線（約 -14℃ より下の値になる）
constexpr int NTC_OPEN_MV = 2800;
// 直射日光の上限。非直線の補正は明るい側で急に大きくなり、サーバーの上限も超える
constexpr float LUX_MAX = 120000.0f;

constexpr unsigned long PRINT_INTERVAL_MS = 2000;
constexpr unsigned long POST_INTERVAL_MS = 600UL * 1000;
constexpr unsigned long WIFI_RETRY_MS = 30UL * 1000;
constexpr unsigned long WIFI_GIVEUP_MS = 15UL * 60 * 1000;
constexpr int POST_FAIL_LIMIT = 6;
// HTTP の接続・TLS・応答待ちの合計（45秒）より長くする
constexpr uint32_t WDT_TIMEOUT_MS = 60 * 1000;

extern const uint8_t caBundleStart[] asm("_binary_x509_crt_bundle_start");
extern const uint8_t caBundleEnd[] asm("_binary_x509_crt_bundle_end");

struct Reading {
  bool hasAir, hasLux;
  float celsius, humidity, lux, soilCelsius;
  int ntcMv, moistOffMv, moistOnMv, ecForwardMv, ecReverseMv;
};

NetworkClientSecure netClient;
unsigned long lastPrint = 0;
unsigned long lastPost = 0;
unsigned long lastWifiTry = 0;
unsigned long wifiUpAt = 0;
bool posted = false;
int postFailCount = 0;

bool readSht40(float &celsius, float &humidity) {
  Wire.beginTransmission(SHT40_ADDR);
  Wire.write(0xFD);
  if (Wire.endTransmission() != 0) return false;
  delay(10);
  if (Wire.requestFrom(SHT40_ADDR, (uint8_t)6) != 6) return false;
  uint8_t buf[6];
  for (auto &b : buf) b = Wire.read();
  float rawT = (buf[0] << 8) | buf[1];
  float rawH = (buf[3] << 8) | buf[4];
  celsius = -45 + 175 * rawT / 65535;
  // サーバーはちょうど 0% と 100% を故障とみなし、気温も捨てる
  humidity = constrain(-6 + 125 * rawH / 65535, 0.1f, 99.9f);
  return true;
}

bool writeVeml(uint8_t reg, uint16_t value) {
  Wire.beginTransmission(VEML7700_ADDR);
  Wire.write(reg);
  Wire.write(value & 0xFF);
  Wire.write(value >> 8);
  return Wire.endTransmission() == 0;
}

bool readVeml(uint8_t reg, uint16_t &value) {
  Wire.beginTransmission(VEML7700_ADDR);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(VEML7700_ADDR, (uint8_t)2) != 2) return false;
  uint8_t low = Wire.read();
  uint8_t high = Wire.read();
  value = (high << 8) | low;
  return true;
}

// 日なたでも飽和しないように、ゲイン 1/8・積分 25 ms にする（約 14万 lx まで）。
// 換算の係数と、明るい側の非直線の補正は Vishay のアプリケーションノート 84323 の値
bool readLux(float &lux) {
  if (!writeVeml(0x00, 0x1300)) return false;
  delay(100);
  uint16_t counts;
  if (!readVeml(0x04, counts)) return false;
  float x = counts * 2.1504f;
  lux = (((6.0135e-13f * x - 9.3924e-9f) * x + 8.1488e-5f) * x + 1.0023f) * x;
  lux = min(lux, LUX_MAX);
  return true;
}

int averageMv(int pin, int samples) {
  long sum = 0;
  for (int i = 0; i < samples; i++) sum += analogReadMilliVolts(pin);
  return sum / samples;
}

// 1 MHz の矩形波を 10kΩ とパッドに通し、BAT54 で整流した電圧を読む。
// 土が湿るとパッドの容量が増えて、電圧が下がる
int readMoistureMv() {
  ledcAttach(PIN_MOIST_DRV, 1000000, 4);
  ledcWrite(PIN_MOIST_DRV, 8);
  delay(30);
  int mv = averageMv(PIN_MOIST_SENSE, 16);
  ledcDetach(PIN_MOIST_DRV);
  pinMode(PIN_MOIST_DRV, OUTPUT);
  digitalWrite(PIN_MOIST_DRV, LOW);
  return mv;
}

// EC_A を HIGH、EC_B を LOW にした側の E1 の電圧から、土の抵抗の目安を出す。
// 向きを入れ替えて電極の分極を避ける。入力のままなら EC_SENSE は浮く
void readEc(int &mvForward, int &mvReverse) {
  pinMode(PIN_EC_A, OUTPUT);
  pinMode(PIN_EC_B, OUTPUT);
  digitalWrite(PIN_EC_A, HIGH);
  digitalWrite(PIN_EC_B, LOW);
  delayMicroseconds(200);
  mvForward = averageMv(PIN_EC_SENSE, 8);
  digitalWrite(PIN_EC_A, LOW);
  digitalWrite(PIN_EC_B, HIGH);
  delayMicroseconds(200);
  mvReverse = averageMv(PIN_EC_SENSE, 8);
  pinMode(PIN_EC_A, INPUT);
  pinMode(PIN_EC_B, INPUT);
}

// NTC（10kΩ・B3435）を下側、10kΩ を上側にした分圧
float ntcCelsius(int mv) {
  float ohm = 10000.0f * mv / (3300 - mv);
  return 1 / (1 / 298.15f + log(ohm / 10000.0f) / 3435) - 273.15f;
}

Reading readSensors() {
  Reading r;
  r.hasAir = readSht40(r.celsius, r.humidity);
  r.hasLux = readLux(r.lux);
  readEc(r.ecForwardMv, r.ecReverseMv);
  r.ntcMv = analogReadMilliVolts(PIN_NTC_SENSE);
  r.soilCelsius = ntcCelsius(r.ntcMv);
  r.moistOffMv = analogReadMilliVolts(PIN_MOIST_SENSE);
  r.moistOnMv = readMoistureMv();
  return r;
}

int toServerAdc(int moistMv) {
  long adc = map(moistMv, MOIST_WATER_MV, MOIST_AIR_MV, SERVER_WATER_ADC, SERVER_AIR_ADC);
  return constrain(adc, SERVER_WATER_ADC, SERVER_AIR_ADC);
}

void printReading(const Reading &r) {
  if (r.hasAir) {
    Serial.printf("sht40: %.2f C  %.1f %%\n", r.celsius, r.humidity);
  } else {
    Serial.println("sht40: no response");
  }
  if (r.hasLux) {
    Serial.printf("veml7700: %.1f lx\n", r.lux);
  } else {
    Serial.println("veml7700: no response");
  }
  Serial.printf("moist mV: off=%d on=%d  soil: %.1f C\n", r.moistOffMv, r.moistOnMv, r.soilCelsius);
  Serial.printf("ec mV: forward=%d reverse=%d\n", r.ecForwardMv, r.ecReverseMv);
}

// 土の水分と照度はサーバーで必須なので、読めないときは送らない。
// 気温と湿度は欠けていても受け付けるので、項目を外して送る
void postReading(const Reading &r) {
  if (!r.hasLux || r.moistOnMv < MOIST_FAULT_MV) {
    Serial.println("post: skipped (moisture or light sensor fault)");
    return;
  }
  char air[48] = "";
  if (r.hasAir) {
    snprintf(air, sizeof(air), ",\"temp\":%.1f,\"humidity\":%.1f", r.celsius, r.humidity);
  }
  char soil[24] = "";
  if (r.ntcMv < NTC_OPEN_MV && r.soilCelsius > -40 && r.soilCelsius < 85) {
    snprintf(soil, sizeof(soil), ",\"soil_temp\":%.1f", r.soilCelsius);
  }
  char payload[160];
  snprintf(payload, sizeof(payload), "{\"soil_adc\":%d,\"lux\":%.1f%s%s}",
           toServerAdc(r.moistOnMv), r.lux, air, soil);
  Serial.printf("post: %s\n", payload);

  HTTPClient http;
  http.begin(netClient, FUNCTION_URL);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("x-device-key", DEVICE_KEY);
  http.setConnectTimeout(10000);
  // 通知するときはサーバーがセリフを作るので、応答に数秒かかる
  http.setTimeout(20000);
  esp_task_wdt_reset();
  int code = http.POST(payload);
  if (code > 0) {
    Serial.printf("HTTP %d %s\n", code, http.getString().c_str());
  } else {
    Serial.printf("post failed: %s\n", http.errorToString(code).c_str());
  }
  http.end();
  // 4xx は鍵の間違いなどで、再起動しても直らないので数えない
  postFailCount = (code < 0 || code >= 500) ? postFailCount + 1 : 0;
  if (postFailCount >= POST_FAIL_LIMIT) ESP.restart();
}

void keepWifi() {
  unsigned long now = millis();
  if (WiFi.status() == WL_CONNECTED) {
    wifiUpAt = now;
    return;
  }
  if (now - wifiUpAt >= WIFI_GIVEUP_MS) ESP.restart();
  if (now - lastWifiTry >= WIFI_RETRY_MS) {
    lastWifiTry = now;
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  }
}

// 固まったら再起動する。コア 3 系では起動時に初期化済みなら、設定し直す
void startWatchdog() {
  esp_task_wdt_config_t config = {.timeout_ms = WDT_TIMEOUT_MS, .idle_core_mask = 0, .trigger_panic = true};
  if (esp_task_wdt_init(&config) == ESP_ERR_INVALID_STATE) esp_task_wdt_reconfigure(&config);
  esp_task_wdt_add(NULL);
}

void setup() {
  Serial.begin(115200);
  // PC がつながっていない USB 電源でも、出力で待たされないようにする
  Serial.setTxTimeoutMs(0);
  delay(1500);
  startWatchdog();

  // Q1 は P チャネルで、LOW にすると SHT40・VEML7700・NTC に電気が通る
  pinMode(PIN_PWR_EN, OUTPUT);
  digitalWrite(PIN_PWR_EN, LOW);
  pinMode(PIN_MOIST_DRV, INPUT);
  pinMode(PIN_EC_A, INPUT);
  pinMode(PIN_EC_B, INPUT);
  delay(20);
  Wire.begin(PIN_SDA, PIN_SCL);

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  netClient.setCACertBundle(caBundleStart, caBundleEnd - caBundleStart);
  netClient.setHandshakeTimeout(15);
  Serial.println("planterai stake v0.1");
}

void loop() {
  esp_task_wdt_reset();
  keepWifi();
  unsigned long now = millis();
  if (now - lastPrint < PRINT_INTERVAL_MS) return;
  lastPrint = now;

  Reading r = readSensors();
  printReading(r);
  if (WiFi.status() == WL_CONNECTED && (!posted || now - lastPost >= POST_INTERVAL_MS)) {
    posted = true;
    lastPost = now;
    postReading(r);
  }
}
