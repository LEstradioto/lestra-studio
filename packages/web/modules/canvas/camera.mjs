// Spatial camera: screen = world * z + (x, y). One transform per frame, eased zoom around a pivot.
export const MIN_ZOOM = 0.08;
export const MAX_ZOOM = 3;
const clampZoom = z => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

export function createCamera(viewport, world, onChange) {
  const cam = { x: 0, y: 0, z: 1 };
  let goal = null, flight = null, frame = 0, last = 0, settle = 0;

  function paint() {
    world.style.transform = `translate3d(${cam.x}px, ${cam.y}px, 0) scale(${cam.z})`;
    world.style.setProperty("--inv-z", String(1 / cam.z));
    world.style.setProperty("--ink-k", String(Math.min(2.4, Math.max(1, (1 / cam.z) ** 0.6))));
    let step = 24 * cam.z;
    while (step < 14) step *= 2;
    viewport.style.setProperty("--gs", `${step}px`);
    viewport.style.setProperty("--gx", `${cam.x % step}px`);
    viewport.style.setProperty("--gy", `${cam.y % step}px`);
    // Composite while moving, then drop the layer so text and vectors re-rasterize sharp.
    world.classList.add("moving");
    clearTimeout(settle);
    settle = setTimeout(() => world.classList.remove("moving"), 160);
    onChange?.(cam);
  }

  function tick(now) {
    frame = 0;
    const dt = Math.min(64, now - last || 16);
    last = now;
    if (flight) {
      const t = Math.min(1, (now - flight.start) / flight.ms);
      const k = 1 - (1 - t) ** 3;
      cam.x = flight.from.x + (flight.to.x - flight.from.x) * k;
      cam.y = flight.from.y + (flight.to.y - flight.from.y) * k;
      cam.z = flight.from.z * (flight.to.z / flight.from.z) ** k;
      if (t >= 1) {
        const done = flight.done;
        flight = null;
        done?.();
      }
    } else if (goal) {
      const k = 1 - Math.exp(-dt / 55);
      cam.z += (goal.z - cam.z) * k;
      if (Math.abs(goal.z - cam.z) < 0.0008 * goal.z) cam.z = goal.z;
      cam.x = goal.sx - goal.wx * cam.z;
      cam.y = goal.sy - goal.wy * cam.z;
      if (cam.z === goal.z) goal = null;
    }
    paint();
    if (flight || goal) schedule();
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(tick);
  }

  const size = () => ({ w: viewport.clientWidth, h: viewport.clientHeight });
  // Screen points are relative to the viewport box, which sits below the Studio header.
  const local = (clientX, clientY) => {
    const box = viewport.getBoundingClientRect();
    return { x: clientX - box.left, y: clientY - box.top };
  };
  const toWorld = (sx, sy) => ({ x: (sx - cam.x) / cam.z, y: (sy - cam.y) / cam.z });
  const toScreen = (wx, wy) => ({ x: wx * cam.z + cam.x, y: wy * cam.z + cam.y });

  function frameFor(rect, { pad = 56, maxZoom = 1, top = 16, bottom = 84 } = {}) {
    const { w, h } = size();
    const z = clampZoom(Math.min((w - pad * 2) / rect.w, (h - top - bottom - pad) / rect.h, maxZoom));
    return { z, x: w / 2 - (rect.x + rect.w / 2) * z, y: top + (h - top - bottom) / 2 - (rect.y + rect.h / 2) * z };
  }

  return {
    get x() { return cam.x; },
    get y() { return cam.y; },
    get z() { return cam.z; },
    size, local, toWorld, toScreen,
    clientToWorld(clientX, clientY) {
      const p = local(clientX, clientY);
      return toWorld(p.x, p.y);
    },
    set(next) {
      goal = flight = null;
      Object.assign(cam, { x: next.x, y: next.y, z: clampZoom(next.z) });
      paint();
    },
    panBy(dx, dy) {
      flight = null;
      cam.x += dx;
      cam.y += dy;
      if (goal) {
        goal.sx += dx;
        goal.sy += dy;
      }
      paint();
    },
    // Zoom by a factor while the world point under (sx, sy) stays put. Eased unless immediate.
    zoomAt(sx, sy, factor, immediate = false) {
      flight = null;
      const z = clampZoom((goal?.z ?? cam.z) * factor);
      const pivot = toWorld(sx, sy);
      if (immediate) {
        goal = null;
        cam.z = z;
        cam.x = sx - pivot.x * z;
        cam.y = sy - pivot.y * z;
        return paint();
      }
      goal = { z, sx, sy, wx: pivot.x, wy: pivot.y };
      last = performance.now();
      schedule();
    },
    flyTo(to, ms = 420) {
      goal = null;
      if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) ms = 1;
      return new Promise(done => {
        flight = { from: { ...cam }, to: { ...to, z: clampZoom(to.z) }, start: performance.now(), ms, done };
        schedule();
      });
    },
    fit(rect, options = {}) {
      if (!rect) return Promise.resolve();
      const to = frameFor(rect, options);
      if (options.animate === false) {
        goal = flight = null;
        Object.assign(cam, to);
        paint();
        return Promise.resolve();
      }
      return this.flyTo(to, options.ms);
    },
    stop() {
      goal = flight = null;
      cancelAnimationFrame(frame);
      frame = 0;
      clearTimeout(settle);
    },
  };
}
