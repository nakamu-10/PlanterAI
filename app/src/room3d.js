import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { modelUrl } from "./models.js";
import { clockAngles, propsShown, roomLook } from "./room.logic.js";

// 歩ける床と障害物と、見回せる範囲は、Blender で置いた目印。見せず、触っても当たらないよう外す
const isMarker = (name) => /^(nav_floor|block_|view_area)/.test(name);

// 目印を、上から見た四角にする（walk.logic.js が使う形）
function footprint(marker) {
  const box = new THREE.Box3().setFromObject(marker);
  return { minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z };
}

// 部屋の光は、Blender で絵に焼き込んである（材質 baked。.blend はリポジトリの外）。
// 部屋の外へ続く床と壁は、別の小さい絵に焼いてある（材質 baked_outside。#156）。
// 焼いた絵には光も色の調子も入っているので、光を当てずにそのまま出す。
// 時刻などで変える部品（dyn_*）は焼かずに、ふつうの材質のまま光を当てる。
// 歩ける床と家具（walkArea）と、見回せる範囲（viewArea）は、目印を外す前に読んでおく
export async function loadRoom() {
  const gltf = await new GLTFLoader().loadAsync(modelUrl("room"));
  const room = gltf.scene;
  const markers = [];
  room.traverse((object) => {
    if (isMarker(object.name)) markers.push(object);
    if (object.isMesh && object.material.name.startsWith("baked")) {
      const baked = object.material;
      object.material = new THREE.MeshBasicMaterial({
        map: baked.map,
        side: baked.side,
        toneMapped: false,
      });
      baked.dispose();
    }
  });
  room.updateMatrixWorld(true);
  const walkArea = {
    floor: footprint(markers.find((marker) => marker.name === "nav_floor")),
    blocks: markers
      .filter((marker) => marker.name.startsWith("block_"))
      .map(footprint),
  };
  const viewMarker = markers.find((marker) => marker.name === "view_area");
  if (!viewMarker) throw new Error("view_area が部屋にありません");
  const viewArea = new THREE.Box3().setFromObject(viewMarker);
  for (const marker of markers) marker.removeFromParent();
  return { room, walkArea, viewArea };
}

// 立ち位置（spot_*）の床の点と、向く先の点と、そこでとるポーズ
export function spotOf(room, name) {
  const spot = room.getObjectByName(`spot_${name}`);
  const look = room.getObjectByName(`spot_${name}_look`);
  if (!spot || !look) throw new Error(`spot_${name} が部屋にありません`);
  return {
    at: spot.getWorldPosition(new THREE.Vector3()),
    look: look.getWorldPosition(new THREE.Vector3()),
    pose: spot.userData.pose,
  };
}

// 空の色（上・下）。昼と夕方は、晴れの色と曇りの色を窓の明るさで混ぜる
const SKY = {
  day: { clear: ["#74b3ee", "#c4e2f8"], dull: ["#8f9ba7", "#bcc4cc"] },
  twilight: { clear: ["#6f7fb8", "#f2b48a"], dull: ["#6d7380", "#a49a94"] },
  night: { clear: ["#1d2547", "#3b4670"], dull: ["#1d2547", "#3b4670"] },
};
const LAMP_GLOW = new THREE.Color("#ffd9a0");

function mixColor(dull, clear, t) {
  return `#${
    new THREE.Color(dull).lerp(new THREE.Color(clear), t).getHexString()
  }`;
}

function drawClouds(ctx) {
  const { width: w, height: h } = ctx.canvas;
  ctx.fillStyle = "rgba(235, 238, 242, 0.85)";
  for (
    const [x, y, r] of [[0.25, 0.25, 0.14], [0.4, 0.22, 0.18], [
      0.75,
      0.4,
      0.16,
    ]]
  ) {
    ctx.beginPath();
    ctx.ellipse(w * x, h * y, w * r * 1.6, h * r, 0, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ガラスの上を流れる雨・雪の絵。上下につながるので、ずらし続けると降って見える
function drawPrecipitation(ctx, kind) {
  const { width: w, height: h } = ctx.canvas;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = ctx.strokeStyle = "rgba(255, 255, 255, 0.75)";
  ctx.lineWidth = 1.5;
  for (let i = 0; i < 40; i++) {
    // 開くたびに模様が変わらないよう、乱数は使わない。縦は等しく並べ、横は黄金比ずつずらして
    // 散らす（単純な掛け算の余りだと、斜めの帯に固まって見えた）
    const x = ((i * 0.618034) % 1) * w;
    // 上下の端にかかる粒が切れて見えないよう、1つ上と1つ下にも描く（はみ出た分だけが残る）
    for (const y of [(i / 40) * h - h, (i / 40) * h, (i / 40) * h + h]) {
      ctx.beginPath();
      if (kind === "rain") {
        ctx.moveTo(x, y);
        ctx.lineTo(x - 2, y + 10);
        ctx.stroke();
      } else {
        ctx.arc(x, y, 1.8, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}
// 1秒に流れる量（ガラスの高さを 1 として）。雪は雨よりゆっくり
const FALL_SPEED = { rain: 1.2, snow: 0.15 };

function drawSky(ctx, { phase, daylight, clouds }) {
  const { width: w, height: h } = ctx.canvas;
  const { clear, dull } = SKY[phase];
  const gradient = ctx.createLinearGradient(0, 0, 0, h);
  gradient.addColorStop(0, mixColor(dull[0], clear[0], daylight));
  gradient.addColorStop(1, mixColor(dull[1], clear[1], daylight));
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, w, h);
  if (clouds) drawClouds(ctx);
  if (phase !== "night") return;
  ctx.fillStyle = "#f5efcf";
  ctx.beginPath();
  ctx.arc(w * 0.7, h * 0.3, h * 0.09, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "rgba(255, 255, 255, 0.7)";
  for (const [x, y] of [[0.2, 0.2], [0.35, 0.45], [0.85, 0.6], [0.15, 0.6]]) {
    ctx.fillRect(w * x, h * y, 2, 2);
  }
}

// 窓の空・日だまり・ランプ・時計の針・棚の小物（dyn_*）を、時刻と鉢のデータに合わせる。
// update は毎フレーム呼んでよい。見た目が変わるときだけ描き直す
export function createRoomLook(room) {
  const find = (name) => {
    const found = room.getObjectByName(name);
    if (!found) throw new Error(`${name} が部屋にありません`);
    return found;
  };
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const skyTexture = new THREE.CanvasTexture(canvas);
  skyTexture.colorSpace = THREE.SRGBColorSpace;
  // 空の面は、上の頂点が v=0 になっている。既定の上下反転のままだと、月が下に出る
  skyTexture.flipY = false;
  const sky = find("dyn_sky");
  sky.material.dispose();
  sky.material = new THREE.MeshBasicMaterial({
    map: skyTexture,
    toneMapped: false,
  });
  const sunpatch = find("dyn_sunpatch");
  const sunOpacity = sunpatch.material.opacity;
  const shade = find("dyn_lamp_shade").material;
  const hourHand = find("dyn_clock_hour");
  const minuteHand = find("dyn_clock_minute");
  const wateringCan = find("dyn_prop_wateringcan");
  const towel = find("dyn_prop_towel");
  // 雨・雪はガラスと同じ形の面を手前に重ねて描く（ガラスの材質は薄く透けるので、絵を貼ると見えない）
  const fallCanvas = document.createElement("canvas");
  // ガラス（横 1.2m・縦 0.9m）と同じ比にする。比が違うと、雪の粒が横に伸びる
  fallCanvas.width = 128;
  fallCanvas.height = 96;
  const fallTexture = new THREE.CanvasTexture(fallCanvas);
  fallTexture.flipY = false;
  fallTexture.wrapT = THREE.RepeatWrapping;
  const glass = find("dyn_glass");
  const fall = new THREE.Mesh(
    glass.geometry,
    new THREE.MeshBasicMaterial({
      map: fallTexture,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    }),
  );
  fall.visible = false;
  glass.add(fall);
  let drawn = "";

  return {
    // data は room.logic.js の roomDataFrom の形
    update(
      now,
      { lux = null, wateredAt = null, lightReachedDay = null, weather = null } =
        {},
    ) {
      const look = roomLook({ now, lux, weather });
      // 子の注ぎ口も、じょうろと一緒に出し入れされる
      const props = propsShown({ now, wateredAt, lightReachedDay });
      wateringCan.visible = props.wateringCan;
      towel.visible = props.towel;
      // 照度の細かな揺れで毎回描き直さないよう、明るさは 10 段階に丸めて比べる
      const key = `${look.phase}:${
        Math.round(look.daylight * 10)
      }:${look.lamp}:${look.clouds}:${look.precipitation}`;
      if (key !== drawn) {
        drawn = key;
        drawSky(canvas.getContext("2d"), look);
        skyTexture.needsUpdate = true;
        sunpatch.visible = look.sunpatch > 0.01;
        sunpatch.material.opacity = sunOpacity * look.sunpatch;
        shade.emissive.copy(look.lamp ? LAMP_GLOW : new THREE.Color(0));
        shade.emissiveIntensity = look.lamp ? 1 : 0;
        fall.visible = look.precipitation !== null;
        if (fall.visible) {
          drawPrecipitation(fallCanvas.getContext("2d"), look.precipitation);
          fallTexture.needsUpdate = true;
        }
      }
      // 絵の上が窓の上（flipY を切っている）なので、ずらす量を減らしていくと下へ流れる
      if (fall.visible) {
        fallTexture.offset.y =
          -((now / 1000 * FALL_SPEED[look.precipitation]) % 1);
      }
      // 壁から部屋の中へ向く軸（+z）で回す。部屋から見て時計回りなので負の向き
      const angles = clockAngles(now);
      hourHand.rotation.z = -angles.hour;
      minuteHand.rotation.z = -angles.minute;
    },
  };
}
