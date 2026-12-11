/* =====================================================================
   Liquid reveal – hero section
   ---------------------------------------------------------------------
   Port of the "Sunny Side" liquid reveal hero. The pointer drives a GPU
   Navier-Stokes fluid; its dye field is thresholded into a mask that tears
   the black & white artwork (top) open to show the colour artwork (under).
   The fluid dissipates, so the colour heals back to black & white.
   ===================================================================== */
(function () {
  'use strict';

  var THREE_SRC = 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js';

  var CONFIG = {
    simResolution: 256,
    dyeResolution: 512,
    dt: 0.016,
    pressureIterations: 20,
    velocityDissipation: 0.962,
    densityDissipation: 0.982,   // higher = colour lingers longer
    mouseForce: 5900,
    splatRadius: 0.001,          // brush size (uv^2). raise for a fatter brush
    splatAmount: 1.0,
    revealSize: 3.9,
    edgeSoftness: 0.5,
    edgeWidth: 0.01,
    idleFrames: 330              // frames of stillness before the loop sleeps
  };

  var reduceMotion = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduceMotion) return;                       // keep the plain grayscale hero

  function loadThree(cb) {
    if (window.THREE) return cb();
    var s = document.createElement('script');
    s.src = THREE_SRC;
    s.onload = cb;
    s.onerror = function () { /* site simply stays in colour / grayscale hero */ };
    document.head.appendChild(s);
  }

  function boot() {
    var THREE = window.THREE;

    var VERT = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

    var ADVECT = [
      'precision highp float; varying vec2 vUv;',
      'uniform sampler2D uVelocity; uniform sampler2D uSource; uniform vec2 texelSize;',
      'uniform float dt; uniform float dissipation;',
      'void main(){',
      '  vec2 vel = texture2D(uVelocity, vUv).xy;',
      '  vec2 coord = vUv - dt * vel * texelSize;',
      '  gl_FragColor = dissipation * texture2D(uSource, coord);',
      '}'
    ].join('\n');

    var SPLAT = [
      'precision highp float; varying vec2 vUv;',
      'uniform sampler2D uTarget; uniform float aspectRatio; uniform vec3 color; uniform vec2 point; uniform float radius;',
      'void main(){',
      '  vec2 p = vUv - point; p.x *= aspectRatio;',
      '  vec3 splat = exp(-dot(p, p) / radius) * color;',
      '  gl_FragColor = vec4(texture2D(uTarget, vUv).xyz + splat, 1.0);',
      '}'
    ].join('\n');

    var DIVERGENCE = [
      'precision highp float; varying vec2 vUv;',
      'uniform sampler2D uVelocity; uniform vec2 texelSize;',
      'void main(){',
      '  float L = texture2D(uVelocity, vUv - vec2(texelSize.x, 0.0)).x;',
      '  float R = texture2D(uVelocity, vUv + vec2(texelSize.x, 0.0)).x;',
      '  float T = texture2D(uVelocity, vUv + vec2(0.0, texelSize.y)).y;',
      '  float B = texture2D(uVelocity, vUv - vec2(0.0, texelSize.y)).y;',
      '  vec2 C = texture2D(uVelocity, vUv).xy;',
      '  if (vUv.x - texelSize.x < 0.0) L = -C.x;',
      '  if (vUv.x + texelSize.x > 1.0) R = -C.x;',
      '  if (vUv.y - texelSize.y < 0.0) B = -C.y;',
      '  if (vUv.y + texelSize.y > 1.0) T = -C.y;',
      '  gl_FragColor = vec4(0.5 * (R - L + T - B), 0.0, 0.0, 1.0);',
      '}'
    ].join('\n');

    var PRESSURE = [
      'precision highp float; varying vec2 vUv;',
      'uniform sampler2D uPressure; uniform sampler2D uDivergence; uniform vec2 texelSize;',
      'void main(){',
      '  float L = texture2D(uPressure, vUv - vec2(texelSize.x, 0.0)).x;',
      '  float R = texture2D(uPressure, vUv + vec2(texelSize.x, 0.0)).x;',
      '  float T = texture2D(uPressure, vUv + vec2(0.0, texelSize.y)).x;',
      '  float B = texture2D(uPressure, vUv - vec2(0.0, texelSize.y)).x;',
      '  float d = texture2D(uDivergence, vUv).x;',
      '  gl_FragColor = vec4((L + R + T + B - d) * 0.25, 0.0, 0.0, 1.0);',
      '}'
    ].join('\n');

    var GRADIENT = [
      'precision highp float; varying vec2 vUv;',
      'uniform sampler2D uPressure; uniform sampler2D uVelocity; uniform vec2 texelSize;',
      'void main(){',
      '  float L = texture2D(uPressure, vUv - vec2(texelSize.x, 0.0)).x;',
      '  float R = texture2D(uPressure, vUv + vec2(texelSize.x, 0.0)).x;',
      '  float T = texture2D(uPressure, vUv + vec2(0.0, texelSize.y)).x;',
      '  float B = texture2D(uPressure, vUv - vec2(0.0, texelSize.y)).x;',
      '  vec2 v = texture2D(uVelocity, vUv).xy - 0.5 * vec2(R - L, T - B);',
      '  gl_FragColor = vec4(v, 0.0, 1.0);',
      '}'
    ].join('\n');

    /* Reference composite: base (B&W, top) mixed with reveal (colour, under) by the
       thresholded dye. Textures are premultiplied; output is premultiplied. */
    var COMPOSITE = [
      'precision highp float; varying vec2 vUv;',
      'uniform sampler2D tBase; uniform sampler2D tReveal; uniform sampler2D tDye;',
      'uniform vec2 fitScale; uniform vec2 fitOffset;',
      'uniform float revealSize; uniform float edgeSoftness; uniform float edgeWidth;',
      'void main(){',
      '  vec2 imgUv = (vUv - fitOffset) / fitScale;',
      '  float inside = step(0.0, imgUv.x) * step(imgUv.x, 1.0) * step(0.0, imgUv.y) * step(imgUv.y, 1.0);',
      '  float d = texture2D(tDye, vUv).r;',
      '  float mask = clamp(smoothstep(edgeSoftness, edgeSoftness + edgeWidth, d * revealSize), 0.0, 1.0);',
      '  vec4 base = texture2D(tBase, imgUv);',
      '  vec4 reveal = texture2D(tReveal, imgUv);',
      '  float lum = dot(reveal.rgb, vec3(0.299, 0.587, 0.114));',
      '  reveal.rgb = clamp(mix(vec3(lum), reveal.rgb, 1.3) * 1.08, 0.0, 1.0) ;',
      '  reveal.rgb = min(reveal.rgb, vec3(reveal.a));',
      '  gl_FragColor = mix(base, reveal, mask) * inside;',
      '}'
    ].join('\n');

    var wrap = document.getElementById('heroFx');
    var canvas = document.getElementById('heroCanvas');
    if (!wrap || !canvas) return;

    var renderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: false, alpha: true, premultipliedAlpha: true });
    } catch (e) { return; }
    if (!renderer.capabilities.isWebGL2) { renderer.dispose(); return; }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x000000, 0);
    renderer.autoClear = false;

    function boxSize() { var r = wrap.getBoundingClientRect(); return { w: Math.max(1, r.width), h: Math.max(1, r.height) }; }
    function applySize() { var b = boxSize(); renderer.setSize(b.w, b.h, false); fitImage(); }

    renderer.getContext().getExtension('OES_texture_float_linear');
    var rtType = THREE.HalfFloatType;

    var camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    var geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 2, 0, 0, 2]), 2));
    var quad = new THREE.Mesh(geo, null);
    quad.frustumCulled = false;
    var scene = new THREE.Scene();
    scene.add(quad);

    function blit(mat, target) {
      quad.material = mat;
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
    }
    function fbo(w, h, filter) {
      var f = filter || THREE.LinearFilter;
      return new THREE.WebGLRenderTarget(w, h, {
        wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping,
        minFilter: f, magFilter: f, format: THREE.RGBAFormat, type: rtType,
        depthBuffer: false, stencilBuffer: false
      });
    }
    function dbl(w, h, filter) {
      return { read: fbo(w, h, filter), write: fbo(w, h, filter),
        swap: function () { var t = this.read; this.read = this.write; this.write = t; } };
    }

    var S = CONFIG.simResolution, D = CONFIG.dyeResolution;
    var velocity = dbl(S, S);
    var pressure = dbl(S, S, THREE.NearestFilter);
    var divergence = fbo(S, S, THREE.NearestFilter);
    var dye = dbl(D, D);
    var simTexel = new THREE.Vector2(1 / S, 1 / S);
    var dyeTexel = new THREE.Vector2(1 / D, 1 / D);

    function prog(frag, uniforms) {
      return new THREE.ShaderMaterial({
        vertexShader: VERT, fragmentShader: frag, uniforms: uniforms,
        depthTest: false, depthWrite: false, blending: THREE.NoBlending
      });
    }
    var advectMat = prog(ADVECT, {
      uVelocity: { value: null }, uSource: { value: null }, texelSize: { value: simTexel },
      dt: { value: 1.0 }, dissipation: { value: 1.0 }
    });
    var splatMat = prog(SPLAT, {
      uTarget: { value: null }, aspectRatio: { value: 1 }, color: { value: new THREE.Vector3() },
      point: { value: new THREE.Vector2() }, radius: { value: CONFIG.splatRadius }
    });
    var divMat = prog(DIVERGENCE, { uVelocity: { value: null }, texelSize: { value: simTexel } });
    var presMat = prog(PRESSURE, { uPressure: { value: null }, uDivergence: { value: null }, texelSize: { value: simTexel } });
    var gradMat = prog(GRADIENT, { uPressure: { value: null }, uVelocity: { value: null }, texelSize: { value: simTexel } });
    var imgAspect = 1202 / 929;
    var compMat = prog(COMPOSITE, {
      tBase: { value: null }, tReveal: { value: null }, tDye: { value: null },
      fitScale: { value: new THREE.Vector2(1, 1) }, fitOffset: { value: new THREE.Vector2(0, 0) },
      revealSize: { value: CONFIG.revealSize }, edgeSoftness: { value: CONFIG.edgeSoftness },
      edgeWidth: { value: CONFIG.edgeWidth }
    });
    // "contain", anchored to the bottom centre of the box (same as the old <img>)
    function fitImage() {
      var b = boxSize(), boxA = b.w / b.h, sx, sy;
      if (boxA > imgAspect) { sy = 1; sx = imgAspect / boxA; } else { sx = 1; sy = boxA / imgAspect; }
      compMat.uniforms.fitScale.value.set(sx, sy);
      compMat.uniforms.fitOffset.value.set((1 - sx) / 2, 0);
    }

    /* ---------------- textures ---------------- */
    function loadTex(url) {
      return new Promise(function (resolve) {
        new THREE.TextureLoader().load(url, function (t) {
          t.minFilter = THREE.LinearFilter; t.magFilter = THREE.LinearFilter;
          t.generateMipmaps = false; t.premultiplyAlpha = true;
          resolve(t);
        }, undefined, function () { resolve(null); });
      });
    }

    /* ---------------- pointer (only inside the hero box) ---------------- */
    var pointer = { x: 0.5, y: 0.5, px: 0.5, py: 0.5, moved: false, inside: false };
    var idle = 0, running = false, ready = false, interacted = false;

    function onMove(cx, cy) {
      var r = wrap.getBoundingClientRect();
      var x = (cx - r.left) / r.width, y = 1 - (cy - r.top) / r.height;
      if (x < 0 || x > 1 || y < 0 || y > 1) { pointer.inside = false; return; }
      if (!pointer.inside) { pointer.px = x; pointer.py = y; pointer.inside = true; }  // no streak on entry
      pointer.x = x; pointer.y = y;
      pointer.moved = true; interacted = true; idle = 0;
      wake();
    }
    window.addEventListener('pointermove', function (e) { onMove(e.clientX, e.clientY); }, { passive: true });
    window.addEventListener('touchmove', function (e) {
      if (e.touches.length) onMove(e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: true });

    function splat(x, y, dx, dy, amount) {
      var b = boxSize();
      splatMat.uniforms.aspectRatio.value = b.w / b.h;
      splatMat.uniforms.point.value.set(x, y);
      splatMat.uniforms.uTarget.value = velocity.read.texture;
      splatMat.uniforms.color.value.set(dx, dy, 0);
      blit(splatMat, velocity.write); velocity.swap();
      splatMat.uniforms.uTarget.value = dye.read.texture;
      splatMat.uniforms.color.value.set(amount, amount, amount);
      blit(splatMat, dye.write); dye.swap();
    }

    function step() {
      if (pointer.moved) {
        var dx = pointer.x - pointer.px, dy = pointer.y - pointer.py;
        splat(pointer.x, pointer.y, dx * CONFIG.mouseForce, dy * CONFIG.mouseForce, CONFIG.splatAmount);
        pointer.px = pointer.x; pointer.py = pointer.y; pointer.moved = false;
      }
      advectMat.uniforms.texelSize.value = simTexel;
      advectMat.uniforms.uVelocity.value = velocity.read.texture;
      advectMat.uniforms.uSource.value = velocity.read.texture;
      advectMat.uniforms.dissipation.value = CONFIG.velocityDissipation;
      blit(advectMat, velocity.write); velocity.swap();

      advectMat.uniforms.texelSize.value = dyeTexel;
      advectMat.uniforms.uVelocity.value = velocity.read.texture;
      advectMat.uniforms.uSource.value = dye.read.texture;
      advectMat.uniforms.dissipation.value = CONFIG.densityDissipation;
      blit(advectMat, dye.write); dye.swap();
      advectMat.uniforms.texelSize.value = simTexel;

      divMat.uniforms.uVelocity.value = velocity.read.texture;
      blit(divMat, divergence);

      renderer.setRenderTarget(pressure.read);
      renderer.clear(true, false, false);
      presMat.uniforms.uDivergence.value = divergence.texture;
      for (var i = 0; i < CONFIG.pressureIterations; i++) {
        presMat.uniforms.uPressure.value = pressure.read.texture;
        blit(presMat, pressure.write); pressure.swap();
      }
      gradMat.uniforms.uPressure.value = pressure.read.texture;
      gradMat.uniforms.uVelocity.value = velocity.read.texture;
      blit(gradMat, velocity.write); velocity.swap();
    }

    function render() {
      compMat.uniforms.tDye.value = dye.read.texture;
      renderer.setRenderTarget(null);
      renderer.clear(true, false, false);
      blit(compMat, null);
    }

    function frame() {
      if (document.hidden) { running = false; return; }
      step(); render();
      idle++;
      if (idle > CONFIG.idleFrames && !pointer.moved) { running = false; return; }  // sleep once the dye has faded
      requestAnimationFrame(frame);
    }
    function wake() {
      if (running || !ready) return;
      running = true;
      requestAnimationFrame(frame);
    }
    document.addEventListener('visibilitychange', function () { if (!document.hidden) wake(); });

    if (window.ResizeObserver) new ResizeObserver(function () { applySize(); if (ready) render(); }).observe(wrap);
    window.addEventListener('resize', function () { applySize(); if (ready) render(); });

    /* ---------------- intro sweep (demo on load) ---------------- */
    function introSweep() {
      var t = 0, lx = 0.5, ly = 0.5;
      (function tick() {
        if (interacted || t > 2.6) return;
        t += CONFIG.dt;
        var a = t * 2.2;
        var x = 0.5 + 0.3 * Math.sin(a), y = 0.55 + 0.24 * Math.sin(a * 1.7);
        var dx = x - lx, dy = y - ly;
        if (Math.abs(dx) + Math.abs(dy) > 0.0001) {
          splat(x, y, dx * CONFIG.mouseForce, dy * CONFIG.mouseForce, CONFIG.splatAmount * 0.9);
        }
        lx = x; ly = y; idle = 0; wake();
        requestAnimationFrame(tick);
      })();
    }
    function whenUnlocked(fn) {
      if (document.body.classList.contains('unlocked') || !document.getElementById('introSection')) return fn();
      var mo = new MutationObserver(function () {
        if (document.body.classList.contains('unlocked')) { mo.disconnect(); fn(); }
      });
      mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }

    Promise.all([loadTex('assets/hero-bw.webp'), loadTex('assets/hero-color.webp')]).then(function (t) {
      if (!t[0] || !t[1]) return;                       // keep the plain <img> fallback
      compMat.uniforms.tBase.value = t[0];
      compMat.uniforms.tReveal.value = t[1];
      imgAspect = t[0].image.width / t[0].image.height;
      applySize();
      ready = true;
      render();
      wrap.classList.add('ready');
      whenUnlocked(function () { setTimeout(introSweep, 600); });
    });
  }

  loadThree(boot);
})();
