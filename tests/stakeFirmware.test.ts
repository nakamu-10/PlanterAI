// スティックのファームウェアが持つ較正値の写しが、サーバーとずれていないかの検証
// 実行: npx tsx tests/stakeFirmware.test.ts
import { readFileSync } from "node:fs";
import { SOIL_CALIBRATION } from "../supabase/functions/_shared/config.ts";

const sketch = readFileSync(
  new URL(
    "../hardware/firmware/planterai_firmware_stake/planterai_firmware_stake.ino",
    import.meta.url,
  ),
  "utf8",
);

let pass = 0, fail = 0;
function assert(name: string, cond: boolean, detail = "") {
  if (cond) {
    pass++;
    console.log(`PASS ${name}`);
  } else {
    fail++;
    console.log(`FAIL ${name} ${detail}`);
  }
}

const constant = (name: string): number =>
  Number(sketch.match(new RegExp(`int ${name} = (\\d+);`))?.[1]);

assert(
  "空気中の値がサーバーと同じ",
  constant("SERVER_AIR_ADC") === SOIL_CALIBRATION.airValue,
);
assert(
  "水中の値がサーバーと同じ",
  constant("SERVER_WATER_ADC") === SOIL_CALIBRATION.waterValue,
);

console.log(`\n結果: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
