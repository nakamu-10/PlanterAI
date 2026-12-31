import { gsap } from "gsap";
import { Draggable } from "gsap/Draggable";
import {
  fetchDashboard,
  fetchRecords,
  isPublicView,
  POT,
  recordTouch,
  sendChatMessage,
} from "./api.js";
import {
  chooseSpot,
  daysTogether,
  decideBubble,
  describeAgo,
  describeForecast,
  imageFor,
  isLongAbsence,
  isOnHeadArea,
  modelFor,
  propPage,
  recallPlace,
  shouldSaveSeenAt,
  TOUCH_HINT_2D,
} from "./home.logic.js";
import { freshLux, roomDataFrom } from "./room.logic.js";
import { createKarami } from "./karami3d.js";
import { potCountLabel } from "./potMenu.logic.js";
import { setupSheet } from "./sheet.js";
import { recentTalk } from "./sheet.logic.js";
import {
  keepQueryOnLinks,
  renderPotSwitcher,
  setupPotMenu,
} from "./potSwitcher.js";

gsap.registerPlugin(Draggable);

const REACTIONS = {
  "満足": {
    poke: ["わっ、なに？", "ふふ、くすぐったいよ", "げんきだよ〜"],
    pet: ["気持ちいい…もっとして", "ふにゃ〜", "ありがとう、うれしいな"],
    lift: ["わわっ、たかいたかい！", "おろして〜！", "じたばたじたばた！"],
  },
  "軽い不満": {
    poke: ["んー、ちょっとかまってほしい気分", "つんつんしないでよ、もう"],
    pet: ["……まあ、悪くないけど", "ちょっとだけ、元気出た"],
    lift: ["ちょっと、急に持ち上げないでよ！", "おろしてってば〜"],
  },
  "不満": {
    poke: ["もう、いい加減にして", "それより早く助けてよ"],
    pet: ["……少し落ち着いた、かも", "なでなで、ありがとう"],
    lift: ["遊んでる場合じゃないってば！", "もう、おろして！"],
  },
  "不安": {
    poke: ["どうしよう、大丈夫かな……", "ねえ、そばにいて"],
    pet: ["ちょっと安心した……", "そばにいてくれると心強いよ"],
    lift: ["こ、こわいよ……おろして", "ゆらさないで〜"],
  },
  "苛立ち": {
    poke: ["もう限界かも……早くなんとかして", "つらいよ、ほんとに"],
    pet: ["……ありがとう、少し楽になった", "お願い、早く様子見てね"],
    lift: [
      "そんなことより、早くなんとかして！",
      "じたばたする元気も、もうないよ……",
    ],
  },
};

const stage = document.getElementById("karamiStage");
const img = document.getElementById("karamiImg");
const loading = document.getElementById("karamiLoading");
const bubble = document.getElementById("karamiBubble");
const recall = document.getElementById("bubbleRecall");
const plantName = document.getElementById("plantName");
const plantDays = document.getElementById("plantDays");
const potCount = document.getElementById("potCount");
const potMenuButton = document.getElementById("potMenuButton");
const potMenu = document.getElementById("potMenu");
setupPotMenu(potMenuButton, potMenu);
const statusMood = document.getElementById("statusMood");
const statusMoodNote = document.getElementById("statusMoodNote");
const statusNextWatering = document.getElementById("statusNextWatering");
const statusWatering = document.getElementById("statusWatering");
const chatForm = document.getElementById("chatForm");
const chatInput = document.getElementById("chatInput");
const homeHeader = document.querySelector(".home-header");

// 鍵なしの app-public は読み取りだけで、チャットは受けない（ADR 0006）
chatForm.hidden = isPublicView;
document.getElementById("recentTalkNote").hidden = !isPublicView;
keepQueryOnLinks();

// ?emotion=不安 や ?moisture=20（土の水分の快適度 0〜100）を付けると、
// その状態に固定する（デモの練習用）。片方だけでもよい
const params = new URLSearchParams(location.search);
const forcedEmotion = params.get("emotion");
const forcedMoisture = params.has("moisture")
  ? Number(params.get("moisture"))
  : null;
const isForced = forcedEmotion !== null || forcedMoisture !== null;
// ?demo を付けると、状態を5秒おきに取りに行く（センサーもデモモードで5秒おきに送る）
const REFRESH_MS = params.has("demo") ? 5_000 : 60_000;
// 動かさずにこれだけ押し続けたら、持ち上げる
const LIFT_PRESS_MS = 350;
let currentEmotion = forcedEmotion ?? "満足";
let currentComplaint = null;
let currentMoisture = forcedMoisture;
// 部屋の窓と小物に使う鉢のデータ（karami3d の setRoomData）
let currentRoomData = roomDataFrom();
let bubbleTimeout = null;
let recallFrame = 0;
let karami3d = null;
// 最後に見た水やりの時刻。開いたときの記録には喜ばず、その後の水やりにだけ喜ぶ
let lastWateringAt;
// 受け取った最後のセリフ（新しいかどうかを比べる相手）
let knownMessage = null;
// アイコンから出し直せるセリフ。今の気分と食い違う古いセリフは入れない
let lastMessage = null;
// 植物のセリフは読み終わるまで出し、触ったときの反応はすぐ消す
const MESSAGE_MS = 8_000;
const REACTION_MS = 2_200;
// どのセリフまで見たかは鉢ごとに覚える。共有すると、別の鉢の新しいセリフで「もう見た」になる
const SEEN_KEY = `planterai:lastSeenMessageAt:${POT}`;
// 前に見ていた時刻も鉢ごとに覚える。久しぶりなら、キャラが歩いてきて迎える
const OPENED_KEY = `planterai:lastOpenedAt:${POT}`;

function showReaction(kind) {
  // ?emotion= などで固定した練習の操作は、本物の鉢の記憶に混ぜない
  if (!isForced) {
    recordTouch(kind).catch((err) => console.error("触った記録に失敗:", err));
  }
  const pool = REACTIONS[currentEmotion]?.[kind] ?? REACTIONS["満足"][kind];
  showBubble(pool[Math.floor(Math.random() * pool.length)]);
}

function showBubble(line, durationMs = REACTION_MS) {
  bubble.textContent = line;
  bubble.classList.add("is-visible");
  setRecallVisible(false);
  clearTimeout(bubbleTimeout);
  bubbleTimeout = setTimeout(hideBubble, durationMs);
}

function hideBubble() {
  bubble.classList.remove("is-visible");
  setRecallVisible(lastMessage !== null);
}

function placeKarami() {
  karami3d?.setSpot(chooseSpot({
    emotion: currentEmotion,
    complaint: currentComplaint,
  }));
}

function setRecallVisible(visible) {
  recall.hidden = !visible;
  cancelAnimationFrame(recallFrame);
  if (visible && karami3d) followHead();
}

// 部屋を横に動かしたり持ち上げたりすると頭も動くので、見えているあいだは毎フレーム合わせる
function followHead() {
  if (recall.hidden) return;
  const place = recallPlace(
    karami3d.headRect(),
    recall.parentElement.getBoundingClientRect(),
    recall.offsetWidth,
    homeHeader.getBoundingClientRect().bottom,
  );
  recall.style.left = `${place.left}px`;
  recall.style.top = `${place.top}px`;
  recallFrame = requestAnimationFrame(followHead);
}

function showMessage(message) {
  knownMessage = message;
  lastMessage = message;
  showBubble(message.message, MESSAGE_MS);
  // どのセリフまで見たかは、この端末にだけ覚えておけばよい
  try {
    localStorage.setItem(SEEN_KEY, message.created_at);
  } catch {
    // 保存できない（プライベートブラウズなど）ときは、次に開いたときにもう一度出るだけ
  }
}

// 前に見ていた時刻。?emotion= などの練習では読み書きしない（本番のデモの前に練習すると、
// 迎える所が出なくなるため）。保存できないときは、毎回初めて開いたことになり、迎えないだけ
function readOpenedAt() {
  if (isForced) return null;
  try {
    return localStorage.getItem(OPENED_KEY);
  } catch {
    return null;
  }
}

function saveOpenedAt() {
  if (isForced) return;
  try {
    localStorage.setItem(OPENED_KEY, new Date().toISOString());
  } catch {
    // 読むときと同じく、迎えないだけ
  }
}

// 前に見ていた時刻から久しぶりなら、キャラが歩いてきて迎える。時刻は迎える直前に読む
// （戻ってすぐまた戻ると、先に迎えた方が時刻を書き換えるので、2回は迎えない）
function greetIfAway() {
  // 読み直しの間にまた裏へ回したら迎えない。次に戻ったときに迎える
  if (document.hidden) return;
  const lastSeenIso = readOpenedAt();
  const greeted = isLongAbsence(lastSeenIso) && karami3d.welcome();
  if (shouldSaveSeenAt(lastSeenIso, greeted)) saveOpenedAt();
}

// スマホではアプリを閉じずに裏へ回し、何日もあとに戻ることがある。開き直しでなく、見えなく
// なった時刻を「前に見ていた時刻」として残し、戻ったときにも久しぶりかを見る。
// 久しぶりなのにまだ迎えていなければ、見えなくなっても書き換えない（shouldSaveSeenAt）。
// 3D ができる前は時刻を書き換えない（読み込み中に裏へ回すと、できたときに久しぶりだと
// 分からなくなる）。戻ったときは、裏にいた間に変わった気分を読み直してから迎える
// （涙が出る機嫌なら喜ばないため）
document.addEventListener("visibilitychange", () => {
  if (!karami3d) return;
  if (!document.hidden) {
    refreshState().finally(greetIfAway);
  } else if (shouldSaveSeenAt(readOpenedAt(), false)) {
    saveOpenedAt();
  }
});

function lastSeenAt() {
  try {
    return localStorage.getItem(SEEN_KEY);
  } catch {
    return null;
  }
}

// 3D が使えないときの 2D 版。サボテンやエバーフレッシュの鉢では、その植物の画像を出す
function setup2d(model) {
  img.src = import.meta.env.BASE_URL + imageFor(model);
  img.alt = plantName.textContent || "カラ美";
  loading.remove();
  document.getElementById("karamiHint").textContent = TOUCH_HINT_2D;
  img.hidden = false;
  const idleTween = gsap.to(img, {
    y: -10,
    rotate: 1.5,
    duration: 2.6,
    ease: "sine.inOut",
    repeat: -1,
    yoyo: true,
  });

  function poke() {
    gsap.timeline()
      .to(img, {
        scaleY: 0.85,
        scaleX: 1.08,
        duration: 0.12,
        ease: "power2.out",
      })
      .to(img, {
        scaleY: 1.15,
        scaleX: 0.94,
        duration: 0.14,
        ease: "power2.out",
      })
      .to(img, { scaleY: 1, scaleX: 1, duration: 0.3, ease: "back.out(3)" });
    showReaction("poke");
  }

  function pet() {
    gsap.timeline()
      .to(img, { rotate: -6, duration: 0.18, ease: "sine.inOut" })
      .to(img, {
        rotate: 6,
        duration: 0.32,
        ease: "sine.inOut",
        repeat: 2,
        yoyo: true,
      })
      .to(img, { rotate: 1.5, duration: 0.2, ease: "sine.inOut" });
    showReaction("pet");
  }

  Draggable.create(img, {
    type: "x,y",
    bounds: { minX: -50, maxX: 50, minY: -50, maxY: 50 },
    onPress() {
      idleTween.pause();
    },
    onDragEnd() {
      const distance = Math.hypot(this.x, this.y);
      gsap.to(img, { x: 0, y: 0, duration: 0.5, ease: "elastic.out(1, 0.5)" });
      if (distance > 10) {
        pet();
      } else {
        poke();
      }
      idleTween.resume();
    },
    onClick() {
      poke();
      idleTween.resume();
    },
  });
}

// 3D 版：短く押して離す＝つつく、頭をドラッグ＝なでる、体をドラッグ＝回す、長押し＝持ち上げる
async function setup3d(model) {
  karami3d = await createKarami(stage, model);
  loading.remove();
  // 最初の読み込みで、3D ができる前にボタンが出ていることがある
  setRecallVisible(!recall.hidden);
  karami3d.setMood({
    emotion: currentEmotion,
    moistureScore: currentMoisture,
  });
  karami3d.setRoomData(currentRoomData);
  placeKarami();
  greetIfAway();
  // ?debug を付けると、コンソールから karami.cheer() などで動きを試せる（デモの練習用）
  if (new URLSearchParams(location.search).has("debug")) {
    window.karami = karami3d;
  }

  const canvas = karami3d.canvas;
  // Android の長押しメニューも出さない
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  let press = null;
  canvas.addEventListener("pointerdown", (e) => {
    // 見学会で何人も同時に触るので、触っている指が離れるまで次の指は無視する
    // （座標が混ざって激しく回ったり、離したことに気づけなくなったりする）。
    // isPrimary では見ない。カラ美の外に置かれた1本目の指が、ほかの人の指を弾いてしまう
    if (e.button !== 0) return;
    const onKarami = karami3d.touches(e.clientX, e.clientY);
    // 部屋に置いたままの指は、カラ美を触る指に譲る（置きっぱなしで誰も触れなくなるため）
    const roomOnly = press?.mode === "room" || press?.mode === "look";
    if (press && !(roomOnly && onKarami)) return;
    if (press) canvas.releasePointerCapture(press.pointerId);
    press = null;
    canvas.setPointerCapture(e.pointerId);
    // カラ美の外は部屋。横にドラッグしたら見回し、動かさずに離したら家具を触る
    if (!onKarami) {
      press = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        mode: "room",
      };
      return;
    }
    press = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      onHead: isOnHeadArea(e.clientX, e.clientY, karami3d.headRect()),
      // 10px 以上動いたら "pet" か "turn"、動かさずに長押ししたら "lift" に決める
      mode: null,
      liftTimer: setTimeout(() => {
        if (press?.mode !== null) return;
        press.mode = "lift";
        karami3d.grab(press.startX, press.startY);
        showReaction("lift");
      }, LIFT_PRESS_MS),
    };
  });
  canvas.addEventListener("pointermove", (e) => {
    if (press?.pointerId !== e.pointerId) return;
    const dx = e.clientX - press.startX;
    const dy = e.clientY - press.startY;
    if (press.mode === "room" && Math.hypot(dx, dy) > 10) press.mode = "look";
    if (press.mode === null && Math.hypot(dx, dy) > 10) {
      // 体でも、縦になでたときはなでる
      press.mode = press.onHead || Math.abs(dy) > Math.abs(dx) ? "pet" : "turn";
    }
    if (press.mode === "turn") karami3d.turn(e.clientX - press.lastX);
    if (press.mode === "lift") karami3d.moveHeld(e.clientX, e.clientY);
    if (press.mode === "look") karami3d.pan(e.clientX - press.lastX);
    press.lastX = e.clientX;
  });
  const release = (e, cancelled) => {
    if (press?.pointerId !== e.pointerId) return;
    clearTimeout(press.liftTimer);
    karami3d.endTurn();
    if (press.mode === "lift") {
      karami3d.drop();
    } else if (!cancelled && press.mode === "pet") {
      karami3d.pet();
      showReaction("pet");
    } else if (!cancelled && press.mode === null) {
      karami3d.poke();
      showReaction("poke");
    } else if (!cancelled && press.mode === "room") {
      openProp(press.startX, press.startY);
    }
    press = null;
  };
  canvas.addEventListener("pointerup", (e) => release(e, false));
  canvas.addEventListener("pointercancel", (e) => release(e, true));
  // 離した合図が来ないまま指を見失っても、press が残ると次から触れなくなる。
  // 普通に離したときは pointerup のあとに来るが、press が空なので何もしない
  canvas.addEventListener("lostpointercapture", (e) => release(e, true));
}

function openProp(clientX, clientY) {
  const page = propPage(
    karami3d.touchedProp(clientX, clientY),
    location.search,
  );
  // 相対の URL だと、末尾のスラッシュが無い /app で開いたときに /records.html へ飛んでしまう
  if (page) location.href = `${import.meta.env.BASE_URL}${page}`;
}

function describeForced() {
  plantName.textContent = "カラ美";
  statusMood.textContent = currentEmotion;
  statusMoodNote.textContent = "（固定）";
}

function renderStatus(data, latest) {
  plantName.textContent = data.device.plant_name;
  renderPotSwitcher(potMenuButton, potMenu, data.pots);
  potCount.textContent = potCountLabel(data.pots);
  chatInput.placeholder = `${data.device.plant_name}に話しかける`;
  plantDays.textContent = `一緒に過ごして ${
    daysTogether(data.device.created_at)
  }日目`;
  statusMood.textContent = currentEmotion;
  statusMoodNote.textContent = latest?.complaint ?? "";
  statusNextWatering.textContent = describeForecast(
    data.trends?.moisture.forecast,
    data.latest_sensor?.scores?.moisture,
  );
  statusWatering.textContent = data.latest_watering
    ? describeAgo(data.latest_watering.created_at)
    : "まだ記録なし";
}

let firstLoad = true;

// シートを広げるたびに読み直す。話しかけた言葉も、読み込みに失敗したあとも次に出る。
// 記録のページと同じ会話（展示では植物のセリフだけ）
let talkLoad = 0;
async function showRecentTalk() {
  const list = document.getElementById("recentTalk");
  const load = ++talkLoad;
  const note = (text) => {
    const item = document.createElement("li");
    item.className = "recent-talk__note";
    item.textContent = text;
    list.replaceChildren(item);
  };
  // 前に読めた会話は、読み直す間も出しておく。読めていなければ（初めて・前に失敗）、読み込み中と出す
  if (!list.querySelector(".recent-talk__item")) note("読み込んでいます…");
  try {
    const rows = recentTalk((await fetchRecords()).conversation);
    // 続けて開け閉めしたときは、最後に読んだ分だけを出す
    if (load !== talkLoad) return;
    if (rows.length === 0) return note("まだ会話がありません。");
    list.replaceChildren(...rows.map((row) => {
      const item = document.createElement("li");
      item.className = `recent-talk__item recent-talk__item--${row.role}`;
      const time = document.createElement("span");
      time.className = "recent-talk__time";
      time.textContent = describeAgo(row.created_at);
      item.append(row.message, time);
      return item;
    }));
  } catch (error) {
    console.error(error);
    if (load === talkLoad) note("会話を読み込めませんでした。");
  }
}

setupSheet({
  sheet: document.querySelector(".home-sheet"),
  handle: document.getElementById("sheetHandle"),
  more: document.getElementById("sheetMore"),
  header: homeHeader,
  onOpen: showRecentTalk,
});

// 読み込んだ鉢のデータを返す（読めなかったときと、気分を固定しているときは null）
async function refreshState() {
  if (isForced) {
    describeForced();
    return null;
  }
  try {
    const data = await fetchDashboard();
    const latest = data.emotion_history?.[0];
    currentEmotion = latest?.emotion ?? "満足";
    currentComplaint = latest?.complaint ?? null;
    // 葉のしおれは、気分ではなく最新の土の水分で決める
    const moisture = data.latest_sensor?.scores?.moisture;
    currentMoisture = typeof moisture === "number" ? moisture : null;
    // 日照が目標に届いた日は、読んだこの時刻の日にする（3D ができるのを待つ間に日付が変わってもずれない）
    currentRoomData = roomDataFrom({
      lux: freshLux(data.latest_sensor),
      lastWateringAt: data.latest_watering?.created_at ?? null,
      lightToday: data.trends?.light_today ?? null,
      weather: data.weather_today ?? null,
    });
    karami3d?.setRoomData(currentRoomData);
    karami3d?.setMood({
      emotion: currentEmotion,
      moistureScore: currentMoisture,
    });
    placeKarami();
    renderStatus(data, latest);

    const wateringAt = data.latest_watering?.created_at ?? null;
    if (lastWateringAt !== undefined && wateringAt !== lastWateringAt) {
      karami3d?.cheer();
      showBubble("お水ありがとう！");
    }
    lastWateringAt = wateringAt;

    const bubbleState = decideBubble({
      known: knownMessage,
      message: data.last_plant_message,
      latestEmotion: latest,
      firstLoad,
      seenAt: lastSeenAt(),
    });
    knownMessage = bubbleState.known;
    lastMessage = bubbleState.recallable;
    if (bubbleState.show) showMessage(bubbleState.known);
    if (!bubble.classList.contains("is-visible")) {
      setRecallVisible(lastMessage !== null);
    }
    firstLoad = false;
    return data;
  } catch (err) {
    console.error(err);
    statusMood.textContent = "—";
    statusMoodNote.textContent = "状態を取得できませんでした";
    return null;
  }
}

recall.addEventListener("click", () => {
  if (lastMessage) showBubble(lastMessage.message, MESSAGE_MS);
});

chatForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  chatInput.value = "";
  // 返事は作り直しを入れて40秒ほどかかることがある
  showBubble("……", 60_000);
  try {
    const data = await sendChatMessage(text);
    // 気分も渡し、気分が変わったら返事も古いセリフとして扱う（読み込み直したときと同じに）
    showMessage({
      message: data.reply,
      emotion: data.emotion,
      created_at: new Date().toISOString(),
    });
  } catch (err) {
    console.error(err);
    showBubble("返事を受け取れませんでした");
  }
});

// iPhone の Safari は、touch-action: none でもカラ美のダブルタップで拡大する。
// 指を離したときの既定の動作を止める（触る操作は pointer イベントで受けているので消えない）
stage.addEventListener("touchend", (e) => e.preventDefault(), {
  passive: false,
});

// どのモデルを出すかは鉢の植物で決まるので、最初のデータを読んでから 3D を用意する
let plantModel = "karami";
refreshState()
  .then((data) => {
    plantModel = modelFor(data?.device.plant_profile);
    return setup3d(plantModel);
  })
  .catch((err) => {
    console.error("3Dモデルを表示できないので、画像で表示します:", err);
    setup2d(plantModel);
  });
setInterval(refreshState, REFRESH_MS);
