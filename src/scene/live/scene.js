import * as THREE from 'three/webgpu';
import { pass } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { toWorld, createLighting } from './terrain.js';
import { TiledPlanet } from './planet.js';
import { orbitCameraPose } from '../camera.ts';
import { LOOKAHEAD_S } from '../tiles/select.ts';
import { createAtmosphere } from './atmosphere.js';
import { createAtmosphereTables } from './atmosphere-tables.js';
import { CLOUDS_BASE, createClouds, loadCloudSet } from './clouds.js';
import { createStars } from './stars.js';
import { createSun } from './sun.js';
import { createEarth } from './earth.js';
import { createOcean } from './ocean.js';
import { bodyFrame, vec } from '../ephemeris';
import { sample } from '../orbit';
import { chooseShot, dawnDusk, earthrise, orbitalSunrise, featureFlyover, nightPass, seededRandom, wantsReshoot, SHOT_FOV_DEG } from '../shots';
import { bodyById } from '../bodies.ts';
import { surfaceReadout, telemetryParts } from '../telemetry';
import { Governor, initialTier, isIntegrated, renderPixelRatio, tier as tierByName } from '../quality.ts';
import { atlasLayers, memoryClass, msaaSamples, sceneGpuBytes } from '../gpu-memory.ts';
import { frameTimes } from '../perf.ts';
import { solveFraming } from '../composition.ts';
import { parseFx } from '../fx.ts';
import { cloudCandidates, cloudReadout, cloudsRecheckDue, overCloudCap } from '../clouds.ts';
import { homePass } from '../home-pass.ts';
import { lightsAround } from '../lights.ts';
import { zoneCoords } from '../timezone.ts';

const DEG = Math.PI / 180;
// Camera defaults. Altitude comes from the body. Tilt (degrees below the horizon beyond the
// geometric dip) and roll come from the framing solver for each viewport unless a preview URL sets them.
export const CAMERA_DEFAULTS = { fovDeg: 50 };
// Where the hero text sits when the page has none to measure, as viewport fractions.
const DEFAULT_TEXT_BOX = { left: 0.06, right: 0.55, top: 0.12, bottom: 0.42 };
const DEFAULT_HEADER_BOTTOM = 0.07;
// Telemetry items hidden on narrow screens, matching the poster readout.
const WIDE_FROM = 4;

// Earth rises this far right of centre: clear of the text in a wide view, still on a phone screen.
const earthRightDeg = (fovDeg, aspect) => Math.min(15, Math.max(4, 0.45 * Math.atan(Math.tan((fovDeg * DEG) / 2) * aspect) / DEG));

function buildShot(body, kind, now, altKm, rand, featureId, rightDeg, ctx) {
  const o = { body, altKm, rand, rightDeg, ctx };
  const feature = body.features.find((f) => f.id === featureId);
  if (feature) return featureFlyover(now, { ...o, features: [feature], anySun: true });
  if (kind === 'dawn-dusk') return dawnDusk(now, o);
  if (kind === 'orbital-sunrise') return orbitalSunrise(now, o);
  if (kind === 'earthrise') return earthrise(now, o) ?? featureFlyover(now, o) ?? dawnDusk(now, o);
  if (kind === 'feature-flyover') return featureFlyover(now, o) ?? dawnDusk(now, o);
  if (kind === 'night-pass') return nightPass(now, o) ?? featureFlyover(now, o) ?? dawnDusk(now, o);
  return chooseShot(now, o);
}

// The home pass plays on a visitor's first live Earth scene only. The flag records that much and no
// location; the module-level copy covers storage that throws.
const HOME_PASS_KEY = 'falsy:home-pass';
let homePassSeen = false;
function homePassDue() {
  if (homePassSeen) return false;
  try {
    return localStorage.getItem(HOME_PASS_KEY) === null;
  } catch {
    return true;
  }
}
function markHomePassSeen() {
  homePassSeen = true;
  try {
    localStorage.setItem(HOME_PASS_KEY, '1');
  } catch {}
}
const browserZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
};

/**
 * Starts the live scene of one body inside `host`.
 * @param {HTMLElement} host
 * Resolves to null when this machine should get the poster instead.
 * @param {{ dataUrl: string, meta: unknown, lean?: boolean, body?: string, settleTimeoutMs?: number, holdGovernor?: boolean, startTier?: import('../quality.ts').TierName, shot?: string | null, timeScale?: number, forceWebGL?: boolean, telemetry?: HTMLElement | null, onFirstFrame?: () => void, onLost?: () => void, farKm?: number, altKm?: number, tiltDeg?: number, rollDeg?: number, fovDeg?: number, tier?: import('../quality.ts').TierName, at?: Date, seed?: number, feature?: string | null, scale?: number, fx?: string | null, benchRepeats?: number, skip?: number, layout?: () => { text: import('../composition.ts').Box, headerBottom: number } | null }} opts
 */
// One tile per array layer. Most scenes hold 512 (see atlasLayers in gpu-memory.ts).
const WANTED_LAYERS = 512;
// Show the scene once every visible tile has its own texels, or this long after the shadow map
// arrives regardless. With no shadow map by twice this, it shows without one.
const SETTLE_TIMEOUT_MS = 6000;
// After a background tab returns, the orbit and Sun have moved on. Past this gap, the last frame
// stays up while the new view loads underneath, then crossfades away.
const RESUME_SNAPSHOT_AFTER_MS = 2000;
const RESUME_SETTLE_TIMEOUT_MS = 5000;
const RESUME_FADE_MS = 1200;
// Past the first screen, the background only peeks out beside content, so it drops to 15 fps.
const THROTTLED_FRAME_MS = 1000 / 15;
// Load is GPU time over the tier's frame interval; 60% keeps a laptop cool. On WebGL2 it's
// the rendered frame interval over the target, so only clearly missed frames count.
const GPU_LIMITS = { limit: 0.6, giveUpLimit: 0.75 };
const CADENCE_LIMITS = { limit: 1.4, giveUpLimit: 1.4 };

async function probeAdapter(forceWebGL) {
  if (forceWebGL || !navigator.gpu) return {};
  const adapter = await navigator.gpu.requestAdapter().catch(() => null);
  if (!adapter) return {};
  const { vendor, architecture, description } = adapter.info ?? {};
  return { layers: Math.min(adapter.limits.maxTextureArrayLayers, WANTED_LAYERS), info: { vendor, architecture, description } };
}

function webglRenderer(gl) {
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
}

export async function startLiveScene(host, opts) {
  const timeScale = opts.timeScale ?? 1;
  const body = bodyById(opts.body);
  const cam = { altKm: opts.altKm ?? body.altKm, fovDeg: opts.fovDeg ?? CAMERA_DEFAULTS.fovDeg, tiltDeg: 0, rollDeg: 0 };
  const frameView = () => {
    const page = opts.layout?.() ?? { text: DEFAULT_TEXT_BOX, headerBottom: DEFAULT_HEADER_BOTTOM };
    const solved = solveFraming({ radiusKm: body.radiusKm, glowKm: body.glowKm, altKm: cam.altKm, fovDeg: cam.fovDeg, aspect: innerWidth / innerHeight, ...page });
    cam.tiltDeg = opts.tiltDeg ?? solved.tiltDeg;
    cam.rollDeg = opts.rollDeg ?? solved.rollDeg;
  };
  frameView();
  const forceWebGL = opts.forceWebGL ?? false;
  const probe = await probeAdapter(forceWebGL);
  let gpuLayers = probe.layers;
  const makeRenderer = async (layers) => {
    // MSAA is set on the scene pass instead (see msaaSamples), so a tier change can switch it.
    const r = new THREE.WebGPURenderer({
      antialias: false,
      logarithmicDepthBuffer: true,
      forceWebGL,
      requiredLimits: layers ? { maxTextureArrayLayers: layers } : undefined,
    });
    await r.init();
    return r;
  };
  // three.js asks for its own adapter, which can differ from ours on dual-GPU machines.
  const renderer = await makeRenderer(gpuLayers).catch(() => {
    gpuLayers = undefined;
    return makeRenderer(undefined);
  });
  const isWebGPU = renderer.backend.isWebGPUBackend;
  const hints = isWebGPU ? { backend: 'WebGPU', ...probe.info } : { backend: 'WebGL2', description: webglRenderer(renderer.backend.gl) };
  // A switch starts at the tier the governor had already settled on for this machine.
  const autoTier = initialTier(hints);
  const startTier = opts.tier ?? (autoTier !== 'poster' && opts.startTier ? opts.startTier : autoTier);
  if (startTier === 'poster') {
    renderer.dispose();
    return null;
  }
  let tier = tierByName(startTier);
  const integrated = isIntegrated(hints);
  // Each scene is sized for the ceiling of the tier it starts at; a body switch starts a new scene.
  const memClass = memoryClass({ tier: startTier, backend: hints.backend, integrated });
  // `scale` is a preview override for comparing render resolutions on one screen.
  const pixelRatio = (t) => (opts.scale ? Math.min(devicePixelRatio, opts.scale) : renderPixelRatio(t, devicePixelRatio, innerWidth, innerHeight));

  let planet;
  let atmosphere;
  let atmosphereTables;
  let clouds = null;
  let cloudSet = null;
  let pipeline;
  let layers;
  // Time spent rendering before the first fade-in. A tab loaded in the background doesn't run it down.
  let loadMs = 0;
  let shadowAtMs = 0;
  let stopped = false;
  let snapshot = null;
  let resumeStarted = 0;
  const dropSnapshot = () => {
    if (!snapshot) return;
    snapshot.remove();
    snapshot.width = snapshot.height = 0;
    snapshot = null;
    resumeStarted = 0;
  };
  let reframe = 0;
  const onResize = () => {
    clearTimeout(reframe);
    reframe = setTimeout(frameView, 150);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(pixelRatio(tier));
    renderer.setSize(innerWidth, innerHeight);
    setSamples();
    // Earthrise's orbit puts Earth where this screen shape can see it; a new shape needs a new orbit.
    if (shot?.kind === 'earthrise' && Math.abs(Math.log(camera.aspect / shotAspect)) > 0.2) reshootPending = true;
  };
  let sun = null;
  let earth = null;
  const teardown = () => {
    stopped = true;
    renderer.setAnimationLoop(null);
    removeEventListener('resize', onResize);
    clearTimeout(reframe);
    planet?.dispose();
    atmosphere?.dispose();
    clouds?.dispose();
    cloudSet?.cancel();
    atmosphereTables?.dispose();
    sun?.dispose();
    earth?.dispose();
    pipeline?.dispose();
    renderer.dispose();
    renderer.domElement.remove();
  };
  // A lost GPU device (driver reset, tab backgrounded under memory pressure) can't be resumed:
  // stop, release what's left, and let the page fall back to the poster.
  renderer.onDeviceLost = () => {
    if (stopped) return;
    teardown();
    dropSnapshot();
    opts.onLost?.();
  };
  renderer.setPixelRatio(pixelRatio(tier));
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.domElement.className = 'live-canvas';
  host.prepend(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const camera = new THREE.PerspectiveCamera(cam.fovDeg, innerWidth / innerHeight, 0.05, 5e5);

  sun = createSun(body);
  const stars = createStars();
  const lighting = createLighting(body);
  const fx = parseFx(opts.fx);
  const streamedLayers = body.tiles.layers.filter((l) => !fx.has(l.id));
  if (fx.has('shadows')) lighting.shadows.value = 0;
  let setGlint = () => {};
  if (body.showsEarth) {
    earth = createEarth({ url: '/textures/earth.webp', lighting });
    scene.add(earth.object);
  }
  scene.add(sun.object, stars);

  try {
    await loadPlanet();
  } catch (err) {
    teardown();
    throw err;
  }
  // The device can be lost while tiles load; teardown has run, so nothing more may start.
  if (stopped) throw new Error('GPU device lost while the scene was loading');
  async function loadPlanet() {
    // The cloud map downloads with the tiles; the scene's first fade-in waits for it.
    // A pinned moment draws the clouds of that moment, as the poster stills were rendered with.
    if (body.clouds && !fx.has('clouds')) {
      const at = opts.at && new Date(opts.at.getTime() + (opts.skip ?? 0) * 1000);
      cloudSet = loadCloudSet(cloudCandidates({ base: CLOUDS_BASE, staticUrl: body.clouds.staticUrl, at }));
    }
    // The terrain material reads sunlight through the atmosphere, so its tables come first.
    const [meta, tables] = await Promise.all([opts.meta, body.atmosphere ? createAtmosphereTables(body.atmosphere, body.radiusKm) : null]);
    atmosphereTables = tables;
    const ocean = body.ocean ? createOcean(body.ocean, { lighting, air: tables, radiusKm: body.radiusKm }) : null;
    setGlint = (t) => ocean?.setGlint(fx.has('glint') ? 'off' : t.glint);
    setGlint(tier);
    if (!meta) throw new Error(`No tiles at ${opts.dataUrl}`);
    if (meta.body !== body.id || Math.abs(meta.radiusKm - body.radiusKm) > 1e-6) console.warn(`Tiles at ${opts.dataUrl} are for ${meta.body}, not ${body.id}.`);
    const deviceLayers = isWebGPU ? gpuLayers ?? 256 : Math.min(WANTED_LAYERS, renderer.backend.gl.getParameter(renderer.backend.gl.MAX_ARRAY_TEXTURE_LAYERS));
    layers = body.memoryCeilings ? atlasLayers({ cls: memClass, tier: tier.name, tileLayers: streamedLayers, clouds: Boolean(cloudSet && tables), maxLayers: deviceLayers }) : deviceLayers;
    if (cloudSet && tables) {
      clouds = createClouds({ body, lighting, tables, set: cloudSet });
      clouds.setTier(tier, fx.has('cloudShadows'));
    }
    // A layer switched off with `fx=` (city lights) is neither fetched nor drawn.
    planet = new TiledPlanet(renderer, { baseUrl: opts.dataUrl, meta, relief: body.relief, seaLevel: body.seaLevel, layers, tileLayers: streamedLayers, lighting, nightLights: body.lights, atmosphere: tables, clouds, ocean, relaxBeyondKm: opts.farKm });
    const tiledPlanet = planet;
    planet.lean = opts.lean ?? true;
    // Tiles stream while the shadow map downloads; the first fade-in waits for it (see the loop).
    planet.init().then(() => (shadowAtMs = loadMs));
    atmosphere = tables && !fx.has('atmosphere') ? createAtmosphere({ tables, terrainHeight: (n) => tiledPlanet.coarseHeight(n), terrainTopKm: tiledPlanet.heightRangeKm[1], shafts: !fx.has('shafts'), viewSteps: tier.atmosphereSteps, clouds }) : null;
    scene.add(planet.mesh);
    sun.useTerrain((n) => tiledPlanet.coarseHeight(n));
    if (atmosphere) scene.add(atmosphere.mesh);
  }

  const blooms = (t) => t.bloom && !fx.has('bloom');
  // The pass's sample count can change in place: the backend rebuilds its target on the next frame.
  const memory = (msaa) => ({ canvasPx: renderer.domElement.width * renderer.domElement.height, msaa, bloom: blooms(tier), atlasLayers: layers, tileLayers: streamedLayers, clouds: Boolean(clouds) });
  const wantedSamples = () => msaaSamples({ cls: memClass, tier: tier.name, integrated, ceilings: Boolean(body.memoryCeilings), preview: Boolean(opts.scale), ...memory(false) });
  pipeline = new THREE.RenderPipeline(renderer);
  const scenePass = pass(scene, camera, { samples: 0 });
  const setSamples = () => {
    const n = wantedSamples();
    if (scenePass.options.samples === n) return;
    scenePass.options.samples = n;
    scenePass.renderTarget.samples = n;
    pipeline.needsUpdate = true;
  };
  const sceneColor = scenePass.getTextureNode('output');
  // Above sunlit cloud and regolith (about 3), whose bloom read as a grey veil: the Sun, its glare, and
  // the brightest glint bloom, fading in over one unit so glint near the cutoff doesn't flicker.
  const bloomPass = bloom(sceneColor, 0.35, 0.5, 4);
  bloomPass.smoothWidth.value = 1;
  const bloomed = sceneColor.add(bloomPass);
  pipeline.outputNode = blooms(tier) ? bloomed : sceneColor;
  setSamples();

  const applyTier = (next) => {
    if (blooms(next) !== blooms(tier)) {
      pipeline.outputNode = blooms(next) ? bloomed : sceneColor;
      pipeline.needsUpdate = true;
    }
    tier = next;
    setGlint(next);
    clouds?.setTier(next, fx.has('cloudShadows'));
    atmosphere?.setSteps(next.atmosphereSteps);
    renderer.setPixelRatio(pixelRatio(next));
    renderer.setSize(innerWidth, innerHeight);
    setSamples();
    state.tier = next.name;
  };

  const wallStart = Date.now();
  const simStart = opts.at?.getTime() ?? wallStart;
  // `skip` starts the clock part-way into the shot, for stills of a chosen moment.
  const simNow = () => new Date(simStart + (opts.skip ?? 0) * 1000 + (Date.now() - wallStart) * timeScale);
  const rand = opts.seed === undefined ? Math.random : seededRandom(opts.seed);
  const lensFor = (kind) => opts.fovDeg ?? SHOT_FOV_DEG[kind] ?? CAMERA_DEFAULTS.fovDeg;
  // With city lights off (`fx=lights`), shot planning doesn't look for them either.
  const viewContext = body.lights && !fx.has('lights') ? { lightsAround } : {};
  const nextShot = (at) => buildShot(body, opts.shot, at, cam.altKm, rand, opts.feature, earthRightDeg(lensFor('earthrise'), innerWidth / innerHeight), viewContext);
  // Each shot brings its own lens. The change happens before the first frame shows, or under a crossfade.
  const applyLens = () => {
    cam.fovDeg = lensFor(shot.kind);
    frameView();
    camera.fov = cam.fovDeg;
    camera.updateProjectionMatrix();
  };
  let shotBuilt = new Date(simStart);
  let shotAspect = innerWidth / innerHeight;
  let reshootPending = false;
  // A view pinned by the URL (posters, previews) stays put even after it goes dark.
  const pinned = Boolean(opts.at || opts.seed !== undefined || opts.skip || opts.feature);
  // A URL that picks the view never gets the home pass, so posters don't depend on this machine's timezone.
  const homeEligible = Boolean(body.shots.homePass) && !pinned && !opts.shot;
  const wantsHome = !opts.feature && (opts.shot === 'home-pass' || (homeEligible && homePassDue()));
  let shot = (wantsHome && homePass(shotBuilt, { body, altKm: cam.altKm, home: zoneCoords(browserZone()), ctx: viewContext })) || nextShot(shotBuilt);
  applyLens();
  const starMatrix = new THREE.Matrix4();
  let lastPose = null;

  function frame() {
    const date = simNow();
    const s = sample(shot.orbit, date);
    const f = bodyFrame(body, date);
    const vBody = [vec.dot(s.v, f.x), vec.dot(s.v, f.y), vec.dot(s.v, f.z)];
    const pose = orbitCameraPose(s.rBody, vBody, body.radiusKm, cam.tiltDeg, cam.rollDeg);

    camera.position.copy(toWorld(s.rBody));
    camera.up.copy(toWorld(pose.up));
    camera.lookAt(toWorld(vec.add(s.rBody, pose.forward)));
    lastPose = pose;
    if (clouds) clouds.uniforms.pixelAngle.value = (cam.fovDeg * DEG) / renderer.domElement.height;
    // Real seconds ahead (capped for fast previews), so a held view (t=0, posters) loads nothing it
    // won't reach; none once a resize has queued a reshoot. Built only when the planet asks.
    const ahead = timeScale > 0 && !reshootPending ? () => {
      const soon = new Date(date.getTime() + LOOKAHEAD_S * 1000 * Math.min(timeScale, 4));
      const sAhead = sample(shot.orbit, soon);
      const fAhead = bodyFrame(body, soon);
      const vAhead = [vec.dot(sAhead.v, fAhead.x), vec.dot(sAhead.v, fAhead.y), vec.dot(sAhead.v, fAhead.z)];
      return orbitCameraPose(sAhead.rBody, vAhead, body.radiusKm, cam.tiltDeg, cam.rollDeg);
    } : undefined;
    planet.update(pose, { fovYRad: cam.fovDeg * DEG, aspect: camera.aspect, viewportHeightPx: renderer.domElement.height }, s.sunBody, ahead);

    const sunW = toWorld(s.sunBody);
    sun.update(camera, sunW, earth?.update(camera, f, sunW, date));
    lighting.sunDir.value.copy(sunW);
    if (atmosphere) {
      atmosphere.uniforms.sunDir.value.copy(sunW);
      atmosphere.update(camera);
    }
    starMatrix.set(f.x[0], f.x[1], f.x[2], 0, f.z[0], f.z[1], f.z[2], 0, -f.y[0], -f.y[1], -f.y[2], 0, 0, 0, 0, 1);
    stars.matrix.copy(starMatrix);
    stars.matrixWorldNeedsUpdate = true;
    return s;
  }

  // Only the scene on screen writes the readout; during a body switch the incoming one stays quiet.
  let telemetryEl = opts.telemetry ?? null;
  let lastTelemetry = 0;
  function updateTelemetry(s, t) {
    if (!telemetryEl || t - lastTelemetry < 500) return;
    lastTelemetry = t;
    const cloudItem = clouds && cloudReadout({ status: clouds.state.status, set: clouds.state.set, now: s.date, overCap: Boolean(clouds.state.polar && overCloudCap(lastPose, body.radiusKm, clouds.state.polar)) });
    const parts = telemetryParts(s, { body: body.name, relief: body.relief, surface: surfaceReadout(planet?.meta.colorPeriod), clouds: cloudItem });
    if (timeScale !== 1) parts.push(`t×${timeScale}`);
    // Nodes are updated in place, so the body switch button keeps focus and hover.
    const label = telemetryEl.querySelector('.body-switch');
    if (label) label.textContent = parts.shift();
    const offset = label ? 1 : 0;
    const spans = [...telemetryEl.querySelectorAll(':scope > span')];
    parts.forEach((text, i) => {
      const span = spans[i] ?? telemetryEl.appendChild(document.createElement('span'));
      if (span.textContent !== text) span.textContent = text;
      span.className = i + offset >= WIDE_FROM ? 'wide' : '';
    });
    for (const extra of spans.slice(parts.length)) extra.remove();
    telemetryEl.dataset.poster = '';
    telemetryEl.dataset.shot = shot.kind;
    telemetryEl.title = `Live: ${shot.kind.replace('-', ' ')}${shot.feature ? ` over ${shot.feature.name}` : ''}. Lit by the Sun's real position now, from a real ${Math.round(s.altKm)} km orbit. Relief is exaggerated ${body.relief}×.`;
  }

  let running = true;
  let throttled = false;
  let lastRender = 0;
  let first = true;
  // three.js timestamp queries add up per-pass spans, which overlap on Apple GPUs and read several times high.
  // Submit-to-done time is the frame's real GPU cost whenever the GPU starts the frame idle.
  const gpuTiming = isWebGPU;
  // `bench=N` renders each frame N times back to back, so a fast GPU stays busy and keeps its
  // clock up, and the log reads a frame's cost rather than the clock's (scripts/posters/bench.mjs).
  const repeats = Math.max(1, Math.round(opts.benchRepeats ?? 1));
  const governor = opts.tier ? null : new Governor(tier.name, gpuTiming ? GPU_LIMITS : CADENCE_LIMITS);
  // While two scenes overlap in a body switch, each sees the other's GPU time as its own load.
  let governorHeld = opts.holdGovernor ?? false;
  const state = {
    frames: 0, body: body.id, shot: shot.kind, get earth() { return earth?.status ?? 'none'; }, get shadow() { return planet.shadow; }, get clouds() { return clouds?.state.status ?? 'none'; }, get cloudSet() { const set = clouds?.state.set; return set ? { source: set.source, valid: set.valid.toISOString() } : null; }, backend: hints.backend, gpu: hints.vendor ?? hints.description, canvas: renderer.domElement, layers, tiles: planet.stats, firstFrameMs: 0, startTier: tier.name,
    tier: tier.name, timing: governor ? (gpuTiming ? 'gpu' : 'cadence') : 'forced', gpuMs: 0, gpuLog: [], load: 0, tierChanges: [],
    framing: cam,
    fx: [...fx],
    get stopped() { return stopped; },
    get held() { return governorHeld; },
    get pixelRatio() { return renderer.getPixelRatio(); },
    integrated,
    get msaa() { return scenePass.options.samples; },
    /** Estimated GPU memory in MB, tallied in gpu-memory.ts. */
    get gpuMemoryMB() { return Math.round(sceneGpuBytes(memory(scenePass.options.samples > 0)) / 1e6); },
    get throttled() { return throttled; },
  };
  const started = performance.now();

  let hiddenAt = 0;

  // Copies the frame just rendered; the canvas contents are only readable within the same task.
  const takeSnapshot = () => {
    dropSnapshot();
    frame();
    pipeline.render();
    const c = document.createElement('canvas');
    c.width = renderer.domElement.width;
    c.height = renderer.domElement.height;
    c.className = 'live-canvas';
    c.setAttribute('aria-hidden', 'true');
    c.getContext('2d')?.drawImage(renderer.domElement, 0, 0);
    renderer.domElement.after(c);
    snapshot = c;
  };

  const fadeSnapshot = () => {
    const c = snapshot;
    if (!c || c.style.opacity === '0') return;
    c.style.transition = `opacity ${RESUME_FADE_MS}ms ease`;
    // A snapshot taken this same frame has no computed style yet, and would vanish without fading.
    getComputedStyle(c).opacity;
    c.style.opacity = '0';
    setTimeout(() => c === snapshot && dropSnapshot(), RESUME_FADE_MS + 100);
  };

  // Stops for good on a machine that can't hold even Low. Once the scene is showing, its last
  // frame stays up instead of switching to a poster of a different place and time.
  const giveUp = () => {
    if (first) {
      teardown();
      dropSnapshot();
      opts.onLost?.();
      return;
    }
    takeSnapshot();
    teardown();
    state.tier = 'frozen';
    if (telemetryEl) telemetryEl.title = 'Paused: the live view was too heavy for this device, so its last frame stays up.';
  };

  let timingBusy = false;
  // Bumped when the log restarts, so a frame still in flight from before can't land in the new one.
  let gpuLogGen = 0;
  // The first frame measured after a restart also waits on work queued before it, like a snapshot or resize.
  // Starts past the first frames, which compile pipelines and would inflate an early step-down's numbers.
  let skipGpuSamples = 6;
  const restartGpuLog = () => {
    state.gpuLog.length = 0;
    gpuLogGen++;
    skipGpuSamples = 1;
  };
  let lastWrites = 0;
  const measure = (interval, renderStart) => {
    if (governorHeld) return;
    const judge = (load) => {
      if (stopped || !governor) return;
      const verdict = governor.sample(load, !first);
      state.load = governor.lastMedian;
      if (verdict !== 'down' && verdict !== 'give-up') return;
      // Giving up before the first frame hands the visitor a poster; after it, the last frame stays up.
      const to = verdict === 'down' ? governor.tier : first ? 'poster' : 'frozen';
      const change = { from: tier.name, to, atMs: Math.round(performance.now() - started), load: governor.lastMedian, gpu: frameTimes(state.gpuLog.slice(-20)) };
      state.tierChanges.push(change);
      // Page-wide, so analytics (which loads late) still sees changes from scenes already gone.
      (window.__falsyTierLog ??= []).push({ ...change, body: state.body, backend: state.backend, gpuName: state.gpu });
      // Announced once state.tier holds the new value, since listeners read it straight away.
      const announce = () => document.dispatchEvent(new CustomEvent('falsy:tier-changed', { detail: { state } }));
      if (verdict === 'give-up') {
        giveUp();
        return announce();
      }
      // Before the first frame shows, nobody sees the change; after, it crossfades like a tab return.
      if (!first) {
        takeSnapshot();
        resumeStarted = performance.now();
      }
      applyTier(tierByName(governor.tier));
      // After the snapshot and resize, so their extra work isn't counted against the new tier.
      restartGpuLog();
      announce();
    };
    if (!gpuTiming) {
      if (interval > 0) judge(interval / (throttled ? THROTTLED_FRAME_MS : 1000 / tier.fps));
      return;
    }
    // Tile uploads are queued GPU work too, so frames that include them aren't judged.
    if (timingBusy || planet.writes !== lastWrites) {
      lastWrites = planet.writes;
      return;
    }
    timingBusy = true;
    const t0 = repeats > 1 ? renderStart : performance.now();
    const gen = gpuLogGen;
    renderer.backend.device.queue.onSubmittedWorkDone().then(() => {
      timingBusy = false;
      const ms = (performance.now() - t0) / repeats;
      state.gpuMs = ms;
      if (gen !== gpuLogGen) return;
      if (skipGpuSamples > 0) skipGpuSamples--;
      else {
        const unit = repeats > 1 ? 100 : 10;
        state.gpuLog.push(Math.round(ms * unit) / unit);
        if (state.gpuLog.length > 120) state.gpuLog.shift();
      }
      judge(ms / (1000 / tier.fps));
    }, () => {
      timingBusy = false;
    });
  };

  // Asks the latest pointer for a newer set. The loop only runs while the tab is visible, so a hidden
  // tab doesn't poll; it checks once when it comes back.
  let cloudsCheckedAt = 0;
  const recheckClouds = (t) => {
    cloudsCheckedAt = t;
    if (!clouds || opts.at || !CLOUDS_BASE) return;
    clouds.refresh(`${CLOUDS_BASE}/latest.json`);
  };

  // A bench batch that outruns the frame interval would queue behind the last one and be timed
  // with its backlog, so the next batch waits for the GPU to finish.
  let batchInFlight = false;
  renderer.setAnimationLoop((t) => {
    if (!running || batchInFlight) return;
    // 0.9 absorbs rAF jitter so a 120 Hz display renders every 4th vsync, and a 60 Hz one every 2nd.
    if (t - lastRender < (throttled ? THROTTLED_FRAME_MS : 1000 / tier.fps) * 0.9) return;
    const interval = lastRender ? t - lastRender : 0;
    lastRender = t;
    // Capped, so a stall the page didn't hear about (sleep, an occluded window) can't run the clock out.
    if (first) loadMs += Math.min(interval, 250);
    const s = frame();
    const renderStart = performance.now();
    for (let i = 0; i < repeats; i++) {
      // Private three.js API, bench only: passes and bloom render once per node frame, and only the
      // animation loop advances it, so each repeat steps it by hand.
      if (i) renderer._nodes.nodeFrame.update();
      pipeline.render();
    }
    if (repeats > 1 && gpuTiming) {
      batchInFlight = true;
      renderer.backend.device.queue.onSubmittedWorkDone().finally(() => (batchInFlight = false));
    }
    state.frames++;
    updateTelemetry(s, t);
    measure(interval, renderStart);
    if (stopped) return;
    // A long visit, or a tab left in the background, ends up over the night side. Crossfade to a
    // new shot from here, waiting until the new view's tiles are in.
    if (!first && !pinned && !governorHeld && (reshootPending || wantsReshoot(shot, shotBuilt, s.date, viewContext))) {
      reshootPending = false;
      shotAspect = innerWidth / innerHeight;
      if (!resumeStarted) takeSnapshot();
      resumeStarted = performance.now();
      shotBuilt = s.date;
      shot = nextShot(shotBuilt);
      applyLens();
      state.shot = shot.kind;
      return;
    }
    if (resumeStarted && (planet.settled() || performance.now() - resumeStarted > RESUME_SETTLE_TIMEOUT_MS)) {
      resumeStarted = 0;
      fadeSnapshot();
    }
    const settleMs = opts.settleTimeoutMs ?? SETTLE_TIMEOUT_MS;
    // The timeout runs from the shadow map's arrival, so shadows and the Sun's halo don't pop in. Settled
    // tiles wait for the clouds but the timeouts don't, so a slow cloud map can't outlast the poster fallback.
    const shadowIn = planet.shadow !== 'loading';
    const cloudsIn = clouds?.state.status !== 'loading';
    if (first && ((shadowIn && ((planet.settled() && cloudsIn) || loadMs - shadowAtMs > settleMs)) || loadMs > settleMs * 2)) {
      first = false;
      planet.lean = false;
      state.firstFrameMs = Math.round(performance.now() - started);
      // Only the page's first scene measures the page load; later ones are body switches.
      window.__falsyPageReady ??= { body: body.id, sinceNavMs: Math.round(performance.now()), renderMs: Math.round(loadMs), hiddenDuringLoad: !!window.__falsyHiddenSinceNav };
      // The home pass belongs to the first visit, so the flag is used up even when it fell back to
      // another shot (Justin's call).
      if (homeEligible) markHomePassSeen();
      cloudsCheckedAt = t;
      opts.onFirstFrame?.();
    } else if (!first && cloudsRecheckDue(cloudsCheckedAt, t)) recheckClouds(t);
  });

  addEventListener('resize', onResize);

  return {
    state,
    dispose() {
      if (!stopped) teardown();
      dropSnapshot();
    },
    /** Everything this scene has on screen: the live canvas, and a frozen frame over it if there is one. */
    surfaces() {
      return [renderer.domElement, snapshot].filter((el) => el?.isConnected);
    },
    // Stops the scene and frees the GPU, leaving a copy of its last frame in its place for the caller to remove.
    freeze() {
      if (stopped || first) return null;
      takeSnapshot();
      const still = snapshot;
      snapshot = null;
      teardown();
      return still;
    },
    setTelemetry(el) {
      telemetryEl = el;
      lastTelemetry = 0;
    },
    holdGovernor(on) {
      governorHeld = on;
      restartGpuLog();
      if (!on) governor?.reset();
    },
    setRunning(on) {
      if (on === running || stopped) return;
      governor?.reset();
      restartGpuLog();
      lastRender = 0;
      if (!on) {
        hiddenAt = performance.now();
        if (!first) takeSnapshot();
      } else {
        if (snapshot) {
          if (performance.now() - hiddenAt > RESUME_SNAPSHOT_AFTER_MS) resumeStarted = performance.now();
          else dropSnapshot();
        }
        recheckClouds(performance.now());
      }
      running = on;
    },
    setThrottled(on) {
      if (on === throttled) return;
      throttled = on;
      governor?.reset();
      restartGpuLog();
      lastRender = 0;
    },
  };
}
