// スティック基板 v0.1 の初回確認用。センサーの値をシリアル（115200）に出すだけで、送信はしない。
// ピンは PlanterAI-files/stake/scripts/circuit.py の ESP32-C3-MINI-1 の割り当て。
#include <Wire.h>

constexpr int PIN_MOIST_SENSE = 0;
constexpr int PIN_EC_SENSE = 1;
constexpr int PIN_PWR_EN = 2;
constexpr int PIN_NTC_SENSE = 3;
constexpr int PIN_SDA = 4;
constexpr int PIN_EC_A = 5;
constexpr int PIN_EC_B = 6;
constexpr int PIN_SCL = 7;
constexpr int PIN_MOIST_DRV = 10;
constexpr int PIN_BOOT = 9;

constexpr uint8_t SHT40_ADDR = 0x44;
constexpr uint8_t VEML7700_ADDR = 0x10;

// Q1 は P チャネルで、LOW にすると +3V3S（SHT40・VEML7700・NTC の上側）に電気が通る
void powerSensors(bool on) {
  digitalWrite(PIN_PWR_EN, on ? LOW : HIGH);
  delay(on ? 20 : 0);
}

void scanI2c() {
  Serial.print("i2c:");
  for (uint8_t addr = 1; addr < 127; addr++) {
    Wire.beginTransmission(addr);
    if (Wire.endTransmission() == 0) {
      Serial.printf(" 0x%02X", addr);
    }
  }
  Serial.println();
}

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
  humidity = constrain(-6 + 125 * rawH / 65535, 0.0f, 100.0f);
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

// 既定の設定（ゲイン 1、積分 100 ms）では 1 カウントが 0.0576 lx
bool readLux(float &lux) {
  if (!writeVeml(0x00, 0x0000)) return false;
  delay(150);
  uint16_t counts;
  if (!readVeml(0x04, counts)) return false;
  lux = counts * 0.0576f;
  return true;
}

int averageMv(int pin, int samples) {
  long sum = 0;
  for (int i = 0; i < samples; i++) sum += analogReadMilliVolts(pin);
  return sum / samples;
}

// 1 MHz の矩形波を 10kΩ とパッドに通し、BAT54 で整流した電圧を読む。
// 土が湿るとパッドの容量が増えて、電圧が下がる向きのはず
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

void setup() {
  Serial.begin(115200);
  delay(1500);
  pinMode(PIN_PWR_EN, OUTPUT);
  pinMode(PIN_MOIST_DRV, INPUT);
  pinMode(PIN_EC_A, INPUT);
  pinMode(PIN_EC_B, INPUT);
  pinMode(PIN_BOOT, INPUT);
  powerSensors(true);
  Wire.begin(PIN_SDA, PIN_SCL);
  Serial.println("stake bring-up v0.1");
  scanI2c();
}

void loop() {
  float celsius, humidity, lux;
  if (readSht40(celsius, humidity)) {
    Serial.printf("sht40: %.2f C  %.1f %%\n", celsius, humidity);
  } else {
    Serial.println("sht40: no response");
  }
  if (readLux(lux)) {
    Serial.printf("veml7700: %.1f lx\n", lux);
  } else {
    Serial.println("veml7700: no response");
  }
  int ecForward, ecReverse;
  readEc(ecForward, ecReverse);
  // 引数の評価順は決まっていないので、駆動の前に測る moist_off を先に読む
  int ntcMv = analogReadMilliVolts(PIN_NTC_SENSE);
  int moistOffMv = analogReadMilliVolts(PIN_MOIST_SENSE);
  int moistOnMv = readMoistureMv();
  Serial.printf("adc mV: ntc=%d moist_off=%d moist_on=%d\n", ntcMv, moistOffMv, moistOnMv);
  Serial.printf("ec mV: forward=%d reverse=%d\n", ecForward, ecReverse);
  Serial.printf("boot button: %s\n", digitalRead(PIN_BOOT) ? "released" : "pressed");
  delay(2000);
}
