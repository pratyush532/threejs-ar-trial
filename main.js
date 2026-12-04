import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { USDZExporter } from 'three/addons/exporters/USDZExporter.js';

// Path to your model, e.g. './models/chair.glb'. Leave null to use the demo cube.
// AR shows things at real-world size: 1 unit = 1 metre.
const MODEL_URL = null;

// Gap to leave between the model and a wall, in metres
const WALL_GAP = 0.01;
// How many AR frames to keep looking for nearby walls after placing
const WALL_CHECK_FRAMES = 30;

// ---------------------------------------------------------------------------
// Normal 3D viewer
// ---------------------------------------------------------------------------
const scene = new THREE.Scene();
const bgColor = new THREE.Color(0x202025);
scene.background = bgColor;

const camera = new THREE.PerspectiveCamera(70, innerWidth / innerHeight, 0.01, 100);
camera.position.set(0.6, 0.5, 0.9);

// alpha: true lets the phone camera show through in AR
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(devicePixelRatio);
renderer.setSize(innerWidth, innerHeight);
renderer.xr.enabled = true;
document.body.appendChild(renderer.domElement);

scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 1.5));
const sun = new THREE.DirectionalLight(0xffffff, 1.5);
sun.position.set(1, 3, 2);
scene.add(sun);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.target.set(0, 0.15, 0);

// Everything that should appear in AR goes inside this group.
// Its origin is the centre of the model's base, so it sits on the floor.
const model = new THREE.Group();
scene.add(model);

// Width (x), height (y) and depth (z) of the model, used to keep it out of walls
const modelSize = new THREE.Vector3();

function addToModel(object) {
  // Move the object so its base is centred on the group's origin
  const box = new THREE.Box3().setFromObject(object);
  const center = box.getCenter(new THREE.Vector3());
  object.position.x -= center.x;
  object.position.y -= box.min.y;
  object.position.z -= center.z;

  model.add(object);
  box.getSize(modelSize);
}

const modelReady = new Promise((resolve, reject) => {
  if (MODEL_URL) {
    new GLTFLoader().load(MODEL_URL, (gltf) => { addToModel(gltf.scene); resolve(); }, undefined, reject);
  } else {
    const cube = new THREE.Mesh(
      new THREE.BoxGeometry(0.3, 0.3, 0.3), // 30 cm cube
      new THREE.MeshStandardMaterial({ color: 0x44aa88 })
    );
    addToModel(cube);
    resolve();
  }
});

// Ring that shows where the model will land on a detected surface
const reticle = new THREE.Mesh(
  new THREE.RingGeometry(0.08, 0.1, 32).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0xffffff })
);
reticle.matrixAutoUpdate = false;
reticle.visible = false;
scene.add(reticle);

function onResize() {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
}
addEventListener('resize', onResize);

// ---------------------------------------------------------------------------
// AR button: WebXR on Android, AR Quick Look on iPhone/iPad
// ---------------------------------------------------------------------------
const arButton = document.getElementById('ar-button');
const overlay = document.getElementById('ar-overlay');
const hint = document.getElementById('ar-hint');
const exitButton = document.getElementById('ar-exit');

async function setupARButton() {
  // 1) WebXR immersive AR (Chrome on ARCore-capable Android phones)
  const webxrAR = navigator.xr
    ? await navigator.xr.isSessionSupported('immersive-ar').catch(() => false)
    : false;
  if (webxrAR) {
    arButton.textContent = 'View in AR';
    arButton.disabled = false;
    arButton.addEventListener('click', startWebXR);
    return;
  }

  // 2) AR Quick Look (Safari on iPhone/iPad), which needs a .usdz file
  if (document.createElement('a').relList.supports('ar')) {
    arButton.textContent = 'Preparing AR…';
    try {
      await prepareQuickLook();
      arButton.textContent = 'View in AR';
      arButton.disabled = false;
      arButton.addEventListener('click', openQuickLook);
    } catch (err) {
      console.error(err);
      arButton.textContent = 'AR failed to load';
    }
    return;
  }

  // 3) Nothing available
  arButton.textContent = window.isSecureContext
    ? 'AR not supported on this device'
    : 'AR needs HTTPS';
}
setupARButton();

// ----- WebXR (Android) -----------------------------------------------------
let hitTestSource = null;
let placed = false;
const savedView = { position: new THREE.Vector3(), target: new THREE.Vector3() };

async function startWebXR() {
  try {
    // Must be called straight from the click: the browser asks for camera permission here
    const session = await navigator.xr.requestSession('immersive-ar', {
      requiredFeatures: ['hit-test'],
      optionalFeatures: ['dom-overlay'],
      domOverlay: { root: overlay },
    });

    renderer.xr.setReferenceSpaceType('local');
    await renderer.xr.setSession(session);

    const viewerSpace = await session.requestReferenceSpace('viewer');
    hitTestSource = await session.requestHitTestSource({ space: viewerSpace });

    session.addEventListener('select', placeModel); // screen tap
    session.addEventListener('end', onSessionEnd);
    onSessionStart();
  } catch (err) {
    console.error(err);
    arButton.textContent = 'Could not start AR';
  }
}

function onSessionStart() {
  savedView.position.copy(camera.position);
  savedView.target.copy(controls.target);
  scene.background = null;  // show the camera feed
  controls.enabled = false;
  model.visible = false;    // hidden until the user places it
  placed = false;
  overlay.style.display = 'block';
  arButton.style.display = 'none';
  setHint('Move your phone slowly to find the floor or a table…');
}

function placeModel() {
  if (!reticle.visible) return;
  model.position.setFromMatrixPosition(reticle.matrix);

  // Turn the model to face the user
  const camPos = new THREE.Vector3().setFromMatrixPosition(renderer.xr.getCamera().matrixWorld);
  model.rotation.set(0, Math.atan2(camPos.x - model.position.x, camPos.z - model.position.z), 0);
  model.updateMatrixWorld();

  model.visible = true;
  placed = true;
  setHint('Tap another spot to move it');

  keepAwayFromWalls();
}

function onSessionEnd() {
  cancelWallCheck();
  hitTestSource?.cancel();
  hitTestSource = null;
  reticle.visible = false;

  model.position.set(0, 0, 0);
  model.rotation.set(0, 0, 0);
  model.visible = true;

  scene.background = bgColor;
  camera.position.copy(savedView.position);
  controls.target.copy(savedView.target);
  controls.enabled = true;

  overlay.style.display = 'none';
  arButton.style.display = '';
  onResize();
}

exitButton.addEventListener('click', () => renderer.xr.getSession()?.end());
// Stop a tap on the Exit button from also placing the model
exitButton.addEventListener('beforexrselect', (e) => e.preventDefault());

function setHint(text) {
  if (hint.textContent !== text) hint.textContent = text;
}

// The surface normal of a hit is the Y axis of its pose (matrix elements 4–6).
// Floors and tables point up; walls are roughly sideways.
function isFloorHit(pose) {
  return pose.transform.matrix[5] > 0.9;  // within about 25° of level
}
function isWallHit(pose) {
  return Math.abs(pose.transform.matrix[5]) < 0.3;
}

// ----- Keep the model out of walls (Android) --------------------------------
// After placing, cast 4 horizontal rays from the model's middle towards its
// left, right, front and back. If a ray hits a wall closer than the model's
// edge, push the model back so its side stops at the wall.
let wallCheck = null;

async function keepAwayFromWalls() {
  cancelWallCheck();

  const session = renderer.xr.getSession();
  const refSpace = renderer.xr.getReferenceSpace();
  if (!session || typeof XRRay === 'undefined') return;

  const check = { base: model.position.clone(), rays: [], sources: null, frames: 0 };
  wallCheck = check;

  // Rays start at half the model's height (between 10 and 50 cm above the floor)
  const height = THREE.MathUtils.clamp(modelSize.y / 2, 0.1, 0.5);
  check.origin = check.base.clone().add(new THREE.Vector3(0, height, 0));

  const halfWidth = modelSize.x / 2;
  const halfDepth = modelSize.z / 2;
  check.rays = [
    { dir: new THREE.Vector3(1, 0, 0), extent: halfWidth },
    { dir: new THREE.Vector3(-1, 0, 0), extent: halfWidth },
    { dir: new THREE.Vector3(0, 0, 1), extent: halfDepth },
    { dir: new THREE.Vector3(0, 0, -1), extent: halfDepth },
  ].map((ray) => ({ ...ray, dir: ray.dir.applyQuaternion(model.quaternion), push: 0 }));

  try {
    const { x, y, z } = check.origin;
    const sources = await Promise.all(check.rays.map(({ dir }) =>
      session.requestHitTestSource({
        space: refSpace,
        offsetRay: new XRRay({ x, y, z, w: 1 }, { x: dir.x, y: dir.y, z: dir.z, w: 0 }),
      })
    ));

    // The user may have tapped again while we were waiting
    if (wallCheck !== check) {
      sources.forEach((source) => source.cancel());
      return;
    }
    check.sources = sources;
  } catch (err) {
    console.warn('Wall check is not available on this device:', err);
    if (wallCheck === check) wallCheck = null;
  }
}

function updateWallCheck(frame) {
  const check = wallCheck;
  const refSpace = renderer.xr.getReferenceSpace();

  check.rays.forEach((ray, i) => {
    for (const hit of frame.getHitTestResults(check.sources[i])) {
      const pose = hit.getPose(refSpace);
      if (!pose || !isWallHit(pose)) continue;

      // Distance from the model's centre to the wall along this ray
      const p = pose.transform.position;
      const distance = (p.x - check.origin.x) * ray.dir.x + (p.z - check.origin.z) * ray.dir.z;

      // How far the model's side would stick into the wall
      ray.push = Math.max(ray.push, ray.extent + WALL_GAP - distance);
      break; // the nearest wall is enough
    }
  });

  // Move the model back from every wall it touches
  model.position.copy(check.base);
  check.rays.forEach((ray) => {
    if (ray.push > 0) model.position.addScaledVector(ray.dir, -ray.push);
  });

  if (++check.frames >= WALL_CHECK_FRAMES) cancelWallCheck();
}

function cancelWallCheck() {
  wallCheck?.sources?.forEach((source) => source.cancel());
  wallCheck = null;
}

// ----- AR Quick Look (iOS) -------------------------------------------------
let usdzUrl = null;

async function prepareQuickLook() {
  await modelReady;
  // Convert the three.js model to .usdz in the browser.
  // Quick Look places it on the floor; it cannot be told to stop at walls.
  const usdz = await new USDZExporter().parseAsync(model, {
    quickLookCompatible: true,
    ar: { anchoring: { type: 'plane' }, planeAnchoring: { alignment: 'horizontal' } },
  });
  usdzUrl = URL.createObjectURL(new Blob([usdz], { type: 'model/vnd.usdz+zip' }));
}

function openQuickLook() {
  // Safari opens AR Quick Look for <a rel="ar"> links that contain an <img>
  const link = document.createElement('a');
  link.rel = 'ar';
  link.href = usdzUrl;
  link.appendChild(document.createElement('img'));
  link.click();
}

// ---------------------------------------------------------------------------
// Render loop
// ---------------------------------------------------------------------------
renderer.setAnimationLoop((time, frame) => {
  if (frame && hitTestSource) {
    // AR: find where the centre of the screen hits the floor or a table.
    // Only the nearest surface counts, so pointing at a wall hides the ring
    // (instead of showing it on the floor behind the wall).
    const refSpace = renderer.xr.getReferenceSpace();
    const hits = frame.getHitTestResults(hitTestSource);
    const nearest = hits.length > 0 ? hits[0].getPose(refSpace) : null;
    const floorPose = nearest && isFloorHit(nearest) ? nearest : null;

    if (floorPose) {
      reticle.matrix.fromArray(floorPose.transform.matrix);
      reticle.visible = true;
      if (!placed) setHint('Tap to place the model');
    } else {
      reticle.visible = false;
      if (!placed) setHint('Point at the floor or a table…');
    }

    if (wallCheck?.sources) updateWallCheck(frame);
  } else {
    controls.update();
  }
  renderer.render(scene, camera);
});
