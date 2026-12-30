# ハードウェア

- `models/`：プランター筐体の3Dプリント用モデル。現在のモデルは
  `models/planter_ver2.stl`
- `firmware/planterai_firmware_oled/`：ESP32 のファームウェア（Arduino
  スケッチ、OLED 表示つき）
  - `FrameMirror.h`：OLED の表示を USB シリアルで PC に送る（受け側は
    `tools/oled_mirror.py`）
  - 書き込む前に `secrets.example.h` を `secrets.h` にコピーし、Wi-Fi・送信先
    URL・デバイスキーを書く（`secrets.h` は git 管理外）
- `firmware/planterai_firmware_stake/`：センサースティック
  v0.1（ESP32-C3）のファームウェア。OLED
  は無い。読んだ値をシリアル（115200）に出し、10分おきに送る
  - `secrets.h` は上と同じ形。鉢ごとに別のデバイスキーを書く
  - Arduino IDE のボードは「ESP32C3 Dev Module」、「USB CDC On Boot」は Enabled
- `tools/`：開発用の Python ツール
  - `oled_mirror.py`：ESP32 の OLED 表示（128x64）を USB シリアルで受けて PC
    に拡大表示する
  - `test_parser.py`：`oled_mirror.py` のパーサのテスト

## 配線（ESP32-DevKitC-32E）

センサーとOLEDのうち、I2C のものは SDA・SCL
の2本を共有する。センサーを足しても、ESP32 側のピンは増えない。

| ESP32  | 接続先                                  | 備考                                                          |
| ------ | --------------------------------------- | ------------------------------------------------------------- |
| 3V3    | SEN0193・BME280・TSL2591・OLED の電源   | TSL2591 は `VIN` につなぐ（`3Vo` ではない）                   |
| GND    | 上の4つの GND                           |                                                               |
| GPIO34 | SEN0193 の `AOUT`                       | ADC1 の入力専用ピン。Wi-Fi を使っても ADC2 のように競合しない |
| GPIO21 | BME280 `SDI`、TSL2591 `SDA`、OLED `SDA` | BME280 は `SDI` が SDA                                        |
| GPIO22 | BME280 `SCK`、TSL2591 `SCL`、OLED `SCL` | BME280 は `SCK` が SCL                                        |

I2C アドレスは、BME280 が `0x76`、TSL2591 が `0x29`、OLED が `0x3C`。BME280
は基板のジャンパで `0x76` を選ぶ（`0x77`
にすると、ファームウェアが見つけられない）。

配線したら、I2C スキャナー（Arduino の標準の Wire
のサンプルなど）を書き込み、シリアルモニタに `0x29`・`0x3C`・`0x76`
の3つが出ることを確かめる。出なければ、SDA と SCL の入れ違いを疑う。OLED
の表示が出ないとき、または数ドットずれるときは、ドライバを SH1106 から SSD1306
に替える（今のファームウェアは SH1106）。
