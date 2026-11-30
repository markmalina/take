import * as THREE from "three";

const duration = 5;
const exporting = new URLSearchParams(location.search).has("export");
document.documentElement.classList.toggle("export", exporting);

const canvas = document.querySelector("#scene");
const caption = document.querySelector("#caption");
const timeline = document.querySelector("#timeline");
const time = document.querySelector("#time");
const play = document.querySelector("#play");

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: exporting });
renderer.setPixelRatio(exporting ? 1 : Math.min(devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.12;
renderer.shadowMap.enabled = true;

const scene = new THREE.Scene();
scene.background = new THREE.Color("#718379");
scene.fog = new THREE.Fog("#718379", 7, 15);
const camera = new THREE.PerspectiveCamera(36, 9 / 16, 0.1, 25);
camera.position.set(0.18, 2.05, 6.25);
camera.lookAt(0, 1.47, 0);

const ambient = new THREE.HemisphereLight("#fff2cf", "#657367", 2.0);
const key = new THREE.DirectionalLight("#ffe2ac", 3.18);
key.position.set(-3, 5, 4);
key.castShadow = true;
key.shadow.mapSize.set(1024, 1024);
key.shadow.normalBias = 0.025;
const rim = new THREE.DirectionalLight("#b6e8d7", 1.55);
rim.position.set(2.5, 3.2, -3.6);
scene.add(ambient, key, rim);

const matte = (color, roughness = 0.55) => new THREE.MeshStandardMaterial({ color, roughness });
function add(parent, geometry, material, x = 0, y = 0, z = 0) {
  const object = new THREE.Mesh(geometry, material);
  object.position.set(x, y, z);
  parent.add(object);
  return object;
}
const stage = add(scene, new THREE.CylinderGeometry(1.54, 1.59, 0.29, 72), matte("#4c6a5b"), 0, 0.15);
stage.receiveShadow = true;
stage.castShadow = true;
const floor = add(scene, new THREE.PlaneGeometry(40, 40), matte("#758c7c"), 0, -0.003);
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;

const jar = new THREE.Group();
jar.position.y = 0.295;
scene.add(jar);
const amber = matte("#bb7637", 0.38);
const bronze = matte("#ca9a55", 0.42);
const jarBody = add(jar, new THREE.CylinderGeometry(0.67, 0.62, 1.72, 60), amber, 0, 0.95);
jarBody.castShadow = true;
add(jar, new THREE.CylinderGeometry(0.635, 0.6, 0.15, 60), matte("#96552f"), 0, 0.10);
add(jar, new THREE.CylinderGeometry(0.54, 0.67, 0.24, 60), amber, 0, 1.88);
add(jar, new THREE.CylinderGeometry(0.57, 0.57, 0.205, 60), bronze, 0, 2.07);
for (const y of [1.991, 2.052, 2.115]) {
  const ridge = add(jar, new THREE.TorusGeometry(0.566, 0.013, 8, 60), matte("#8b5b36"), 0, y);
  ridge.rotation.x = Math.PI / 2;
}
const lidTop = add(jar, new THREE.CylinderGeometry(0.551, 0.566, 0.06, 60), matte("#e0b777"), 0, 2.192);
lidTop.castShadow = true;

const paper = document.createElement("canvas");
paper.width = 640;
paper.height = 432;
const ink = paper.getContext("2d");
ink.fillStyle = "#edcd99";
ink.beginPath();
ink.roundRect(6, 6, 628, 420, 42);
ink.fill();
ink.strokeStyle = "#9f613a";
ink.lineWidth = 3;
ink.beginPath();
ink.roundRect(22, 22, 596, 388, 32);
ink.stroke();
ink.strokeStyle = "#b77943";
ink.lineWidth = 2;
ink.beginPath();
ink.moveTo(100, 285);
ink.lineTo(540, 285);
ink.stroke();
ink.fillStyle = "#4f3921";
ink.font = "bold 60px Georgia,serif";
ink.textAlign = "center";
ink.fillText("ГРАНОЛА", 320, 365);
const label = new THREE.CanvasTexture(paper);
label.colorSpace = THREE.SRGBColorSpace;
const labelFace = add(jar, new THREE.PlaneGeometry(1.19, 0.8),
  new THREE.MeshStandardMaterial({ map: label, transparent: true, roughness: 1 }), 0, 0.99, 0.662);
labelFace.material.depthWrite = false;

const dark = new THREE.MeshBasicMaterial({ color: "#3e2920" });
const white = new THREE.MeshBasicMaterial({ color: "#fff4d6" });
const red = new THREE.MeshBasicMaterial({ color: "#c67a66" });
const shape = new THREE.CircleGeometry(1, 36);
const eyes = [-0.26, 0.26].map(x => {
  const eye = new THREE.Group();
  eye.position.set(x, 1.15, 0.672);
  jar.add(eye);
  add(eye, shape, dark).scale.set(0.085, 0.104, 1);
  add(eye, shape, white, -0.022, 0.03, 0.004).scale.set(0.021, 0.025, 1);
  return eye;
});
const mouth = new THREE.Group();
mouth.position.set(0, 0.93, 0.676);
jar.add(mouth);
add(mouth, shape, dark).scale.set(0.163, 0.083, 1);
add(mouth, shape, red, 0, -0.036, 0.006).scale.set(0.087, 0.024, 1);
const smileCurve = new THREE.QuadraticBezierCurve3(
  new THREE.Vector3(-0.145, 0.016, 0), new THREE.Vector3(0, -0.14, 0), new THREE.Vector3(0.145, 0.016, 0));
const smile = add(jar, new THREE.TubeGeometry(smileCurve, 24, 0.018, 8, false), dark, 0, 0.969, 0.678);

const pulse = (t, center, radius) => {
  const distance = Math.abs(t - center) / radius;
  return distance < 1 ? (1 + Math.cos(Math.PI * distance)) / 2 : 0;
};
const accents = [1.64, 1.92, 2.20, 2.48, 2.85, 3.12, 3.41, 3.68, 3.94];

function renderAt(seconds) {
  const t = Math.max(0, Math.min(duration, seconds));
  const yawn = pulse(t, 0.66, 0.59);
  const blink = Math.max(pulse(t, 1.29, 0.11), pulse(t, 3.16, 0.10), pulse(t, 4.56, 0.10));
  const speech = Math.max(...accents.map(at => pulse(t, at, 0.13)));
  const recovery = pulse(t, 4.25, 0.33);
  jar.scale.set(1 - 0.044 * yawn + 0.035 * speech, 1 + 0.16 * yawn - 0.052 * speech + 0.025 * recovery, 1);
  jar.rotation.z = 0.023 * yawn + 0.032 * speech * Math.sin(t * 13);
  for (const eye of eyes) eye.scale.y = 1 - 0.94 * blink;
  const open = Math.max(yawn, speech);
  mouth.scale.set(1 - 0.31 * yawn + 0.1 * speech, 0.22 + 1.18 * open, 1);
  mouth.visible = open > 0.10;
  smile.visible = !mouth.visible;
  caption.textContent = t >= 1.52 && t < 4.3 ? "Привет, мир! Я гранола." : "";
  timeline.value = String(t);
  time.textContent = t.toFixed(2).replace(".", ",") + " с";
  renderer.render(scene, camera);
}

function size() {
  const bounds = canvas.getBoundingClientRect();
  renderer.setSize(bounds.width, bounds.height, false);
  camera.aspect = bounds.width / bounds.height;
  camera.updateProjectionMatrix();
}
size();
window.takeAnimatic = { duration, renderAt };
let playing = !exporting;
let current = 0;
let last = performance.now();
function frame(now) {
  if (playing) {
    current = (current + (now - last) / 1000) % duration;
    renderAt(current);
  }
  last = now;
  requestAnimationFrame(frame);
}
play.addEventListener("click", () => {
  playing = !playing;
  play.textContent = playing ? "Пауза" : "Играть";
});
timeline.addEventListener("input", () => {
  playing = false;
  play.textContent = "Играть";
  current = Number(timeline.value);
  renderAt(current);
});
addEventListener("resize", () => { size(); renderAt(current); });
renderAt(0);
if (!exporting) requestAnimationFrame(frame);
