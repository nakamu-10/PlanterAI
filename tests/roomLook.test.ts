// 部屋の窓・日だまり・ランプ・時計（app/src/room.logic.js）の検証
// 実行: npx tsx tests/roomLook.test.ts
import {
  BRIGHT_LUX,
  clockAngles,
  DIM_LUX,
  freshLux,
  LUX_FRESH_MINUTES,
  propsShown,
  roomDataFrom,
  roomLook,
  WATERING_CAN_HOURS,
} from "../app/src/room.logic.js";

let pass = 0;
let fail = 0;

function assert(name: string, condition: boolean) {
  if (condition) {
    pass++;
    console.log(`PASS ${name}`);
  } else {
    fail++;
    console.log(`FAIL ${name}`);
  }
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
// 2026-11-28 の日本時間の h:m
const at = (h: number, m = 0) =>
  Date.parse(`2026-11-28T00:00:00+09:00`) + (h * 60 + m) * 60_000;

{
  assert("昼は昼の空", roomLook({ now: at(12), lux: 2000 }).phase === "day");
  assert(
    "16時は夕方の空",
    roomLook({ now: at(16), lux: 300 }).phase === "twilight",
  );
  assert(
    "6時台は朝焼けの空",
    roomLook({ now: at(6, 30) }).phase === "twilight",
  );
  assert("18時からは夜の空", roomLook({ now: at(18) }).phase === "night");
  assert("5時は夜の空", roomLook({ now: at(5) }).phase === "night");
}

{
  assert(
    "明るい区切り以上なら、一番明るい",
    roomLook({ now: at(12), lux: BRIGHT_LUX + 500 }).daylight === 1,
  );
  assert(
    "暗い区切り以下なら、一番暗い",
    roomLook({ now: at(12), lux: DIM_LUX - 50 }).daylight === 0,
  );
  const half = roomLook({ now: at(12), lux: (DIM_LUX + BRIGHT_LUX) / 2 });
  assert("間の照度は、間の明るさ", near(half.daylight, 0.5));
  assert(
    "照度が分からなければ、明るい日として見せる",
    roomLook({ now: at(12), lux: null }).daylight === 1,
  );
}

{
  assert(
    "日だまりは、昼の明るさで濃くなる",
    near(
      roomLook({ now: at(12), lux: (DIM_LUX + BRIGHT_LUX) / 2 }).sunpatch,
      0.5,
    ),
  );
  assert(
    "夕方と夜は、日だまりを出さない",
    roomLook({ now: at(16), lux: 2000 }).sunpatch === 0 &&
      roomLook({ now: at(20), lux: 2000 }).sunpatch === 0,
  );
}

{
  assert("ランプは18時に点く", roomLook({ now: at(18) }).lamp);
  assert("ランプは寝る22時に消える", !roomLook({ now: at(22) }).lamp);
  assert("昼はランプを消す", !roomLook({ now: at(12) }).lamp);
}

{
  // 天気は、読んだ日（11/28 の朝）のデータとして渡す
  const weatherOf = (weather: string | null) =>
    roomDataFrom({ weather }, at(8)).weather;
  const rainy = roomLook({ now: at(12), weather: weatherOf("rain") });
  assert(
    "雨の日は、雲を出して雨を降らせる",
    rainy.clouds && rainy.precipitation === "rain",
  );
  const cloudy = roomLook({ now: at(12), weather: weatherOf("cloudy") });
  assert(
    "くもりの日は、雲だけで降らせない",
    cloudy.clouds && cloudy.precipitation === null,
  );
  assert(
    "雪の日は雪を降らせる",
    roomLook({ now: at(12), weather: weatherOf("snow") }).precipitation ===
      "snow",
  );
  const rainyNight = roomLook({ now: at(20), weather: weatherOf("rain") });
  assert(
    "夜は雲を出さず、雨は降らせる",
    !rainyNight.clouds && rainyNight.precipitation === "rain",
  );
  const unknownLux = (weather: string) =>
    roomLook({ now: at(12), lux: null, weather: weatherOf(weather) });
  assert(
    "照度が分からないくもり・雨・雪の日は、曇った空にして日だまりを出さない",
    ["cloudy", "rain", "snow"].every((weather) =>
      unknownLux(weather).daylight === 0 && unknownLux(weather).sunpatch === 0
    ),
  );
  assert(
    "照度が分からない晴れの日は、明るい空のまま",
    unknownLux("sunny").daylight === 1,
  );
  assert(
    "照度が分かれば、雨の日も照度で明るさを決める",
    roomLook({ now: at(12), lux: BRIGHT_LUX, weather: weatherOf("rain") })
      .daylight === 1,
  );
  const sunny = roomLook({ now: at(12), weather: weatherOf("sunny") });
  assert(
    "晴れの日と天気が無い日は、何も出さない",
    !sunny.clouds && sunny.precipitation === null &&
      roomLook({ now: at(12), weather: weatherOf(null) }).precipitation ===
        null,
  );
  assert(
    "読み直せないまま日付が変わったら、前の日の雨を降らせない",
    roomLook({ now: at(24, 30), weather: weatherOf("rain") }).precipitation ===
      null,
  );
}

{
  const threeOClock = clockAngles(at(3));
  assert(
    "3時は、短い針が右（四分の一回り）で、長い針が真上",
    near(threeOClock.hour, Math.PI / 2) && near(threeOClock.minute, 0),
  );
  const halfPast = clockAngles(at(15, 30));
  assert(
    "15時半は、短い針が3と4の間で、長い針が真下",
    near(halfPast.hour, Math.PI / 2 + Math.PI / 12) &&
      near(halfPast.minute, Math.PI),
  );
}

{
  const now = at(12);
  const sensor = (minutesAgo: number, lux: unknown = 800) => ({
    filtered: { lux },
    created_at: new Date(now - minutesAgo * 60_000).toISOString(),
  });
  assert("新しい照度は、そのまま使う", freshLux(sensor(10), now) === 800);
  assert(
    "鉢が止まって古くなった照度は、使わない",
    freshLux(sensor(LUX_FRESH_MINUTES), now) === null,
  );
  assert(
    "センサー値や照度が無ければ、使わない",
    freshLux(null, now) === null && freshLux(sensor(10, null), now) === null,
  );
  assert(
    "いつの照度か分からなければ、使わない",
    freshLux({ filtered: { lux: 800 } }, now) === null &&
      freshLux({ filtered: { lux: 800 }, created_at: "不明" }, now) === null,
  );
}

{
  const now = at(12);
  const hoursAgo = (h: number) => new Date(now - h * 3_600_000).toISOString();
  // 読んだ時刻 readAt のデータで、時刻 seenAt に何を出すか
  const shown = (data: object, readAt = now, seenAt = now) =>
    propsShown({ now: seenAt, ...roomDataFrom(data, readAt) });
  const reached = { lux_hours: 5000, target: 4000 };
  assert(
    "水やりのあとは、じょうろを出す",
    shown({ lastWateringAt: hoursAgo(2) }).wateringCan,
  );
  assert(
    "水やりから時間がたったら、じょうろをしまう",
    !shown({ lastWateringAt: hoursAgo(WATERING_CAN_HOURS) }).wateringCan,
  );
  assert(
    "水やりの記録が無いか読めなければ、じょうろを出さない",
    !shown({ lastWateringAt: null }).wateringCan &&
      !shown({ lastWateringAt: "不明" }).wateringCan,
  );
  assert(
    "今日の日照が目標に届いたら、タオルを出す",
    shown({ lightToday: reached }).towel,
  );
  assert(
    "目標に届いていない日と、日照が分からない日は、タオルを出さない",
    !shown({ lightToday: { lux_hours: 3000, target: 4000 } }).towel &&
      !shown({ lightToday: null }).towel,
  );
  assert(
    "読み直せないまま日付が変わったら、前の日のタオルをしまう",
    !shown({ lightToday: reached }, at(23), at(24, 30)).towel,
  );
  assert(
    "同じ日のうちなら、あとで見てもタオルを出す",
    shown({ lightToday: reached }, at(9), at(23, 30)).towel,
  );
  const empty = propsShown({ now, ...roomDataFrom() });
  assert(
    "データが無くても、何も出さずに動く",
    !empty.wateringCan && !empty.towel,
  );
}

console.log(`\n結果: ${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
