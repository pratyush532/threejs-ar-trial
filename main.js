import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { USDZExporter } from 'three/addons/exporters/USDZExporter.js';

// Path to your model, e.g. './models/chair.glb'. Leave null to use the demo cube.
// AR shows things at real-world size: 1 unit = 1 metre.
const MODEL_URL = null;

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
// Its origin should be at the bottom of the model, so it sits on the floor.
const model = new THREE.Group();
scene.add(model);

const modelReady = new Promise((resolve, reject) => {
  if (MODEL_URL) {
    new GLTFLoader().load(MODEL_URL, (gltf) => { model.add(gltf.scene); resolve(); }, undefined, reject);
  } else {
    const cube = new THREE.Mesh(
      new THREE.BoxGeometry(0.3, 0.3, 0.3), // 30 cm cube
      new THREE.MeshStandardMaterial({ color: 0x44aa88 })
    );
    cube.position.y = 0.15;
    model.add(cube);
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

  model.visible = true;
  placed = true;
  setHint('Tap another spot to move it');
}

function onSessionEnd() {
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

// ----- AR Quick Look (iOS) -------------------------------------------------
let usdzUrl = null;

async function prepareQuickLook() {
  await modelReady;
  // Convert the three.js model to .usdz in the browser
  const usdz = await new USDZExporter().parseAsync(model);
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
    // AR: find where the centre of the screen hits a real surface
    const hits = frame.getHitTestResults(hitTestSource);
    if (hits.length > 0) {
      const pose = hits[0].getPose(renderer.xr.getReferenceSpace());
      reticle.matrix.fromArray(pose.transform.matrix);
      reticle.visible = true;
      if (!placed) setHint('Tap to place the model');
    } else {
      reticle.visible = false;
    }
  } else {
    controls.update();
  }
  renderer.render(scene, camera);
});
                                                  
