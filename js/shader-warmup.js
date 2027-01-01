// Compiles the shaders behind the loading screen, so that nothing stalls once the city is on screen.

// Overlapping compileAsync() jobs keep compilation moving while individual jobs yield to the browser
const COMPILE_POOL = 16;
const nextTask = () => (globalThis.scheduler?.yield ? globalThis.scheduler.yield() : new Promise((resolve) => setTimeout(resolve, 0)));

/** Hides what has no lights in it, which every compileAsync() would otherwise go through looking for them. Returns what it hid */
function hideUnlit(root, hidden = []) {
  for (const child of root.children) {
    let lit = false;
    child.traverse((o) => { lit ||= o.isLight === true; });
    if (lit) hideUnlit(child, hidden);
    else if (child.visible) {
      child.visible = false;
      hidden.push(child);
    }
  }
  return hidden;
}

async function precompileShaders({ renderer, scene, camera, rendering, loading }) {
  const { renderPipeline, passes: passNodes } = rendering;
  const [gBuffer] = passNodes;
  await loading.show('Preparing reflections and bloom...', 'postFX');
  // An empty frame first: it sets up the post-processing chain, which configures the passes' render targets
  // (MSAA samples, depth format), so the pipelines compiled below are the very ones the passes ask for
  scene.visible = false;
  renderPipeline.render();
  scene.visible = true;
  loading.mark('postFX');

  // Every visible object with frustum culling off (like the warm-up frame below). Plain meshes that share
  // a material share its shader, so one job compiles them in turn (the first build serves the rest); every
  // instanced mesh gets a build of its own unless its chunks share a pipeline
  const culled = [];
  const jobs = [];
  const jobByMaterial = new Map();
  const pipelines = new Set();
  scene.traverseVisible((o) => {
    if (o.frustumCulled) {
      culled.push(o);
      o.frustumCulled = false;
    }
    if (!o.isMesh && !o.isLine && !o.isPoints && !o.isSprite) return;
    // Use the first visible chunk: the original representative may be in an inactive tree cell. Shadow stand-ins
    // only draw in the shadow maps (the warm-up frame compiles those).
    if (o.userData.shadowProxy) return;
    const pipeline = o.userData.sharesPipelineWith || o;
    if (pipelines.has(pipeline)) return;
    pipelines.add(pipeline);
    if (o.isInstancedMesh || Array.isArray(o.material)) {
      jobs.push([o]);
      return;
    }
    let job = jobByMaterial.get(o.material);
    if (!job) {
      job = [];
      jobByMaterial.set(o.material, job);
      jobs.push(job);
    }
    job.push(o);
  });

  // Each pass compiles the objects on its layers
  const passes = passNodes.map((node) => ({
    node,
    jobs: jobs.map((job) => job.filter((object) => object.layers.test(node.getLayers()))).filter((job) => job.length > 0)
  }));
  const total = passes.reduce((sum, { jobs }) => sum + jobs.length, 0);
  await loading.show(`Compiling scene shaders... 0 / ${total} batches`, 'compile', false);
  const compile = async (object) => {
    // Each compile starts in a task of its own: compileAsync() keeps one precompilation state on the renderer,
    // which must not be mid-step for two of them in the same microtask checkpoint
    await nextTask();
    try {
      await renderer.compileAsync(object, camera, scene);
    } catch (e) {
      console.warn('[compile]', e); // the warm-up frame compiles it instead
    }
  };
  let done = 0;
  const cameraMask = camera.layers.mask;
  const rendererContext = renderer.contextNode;
  const rendererLighting = renderer.lighting;
  // Compiling the lighting updates the pass it reads: a nested render of the scene, which would build shaders of its own
  gBuffer.updateBefore = () => {};
  const hidden = hideUnlit(scene);
  for (const object of jobs.flat()) object.visible = true;
  for (const { node, jobs } of passes) {
    renderer.setRenderTarget(node.renderTarget);
    renderer.setMRT(node.getMRT());
    renderer.contextNode = rendererContext; // which the pass's own extends. Pipelines are looked up by its identity.
    renderer.contextNode = node._getContextNode(renderer);
    renderer.lighting = node.lighting || rendererLighting;
    camera.layers.mask = node.getLayers().mask;
    let next = 0;
    const worker = async () => {
      while (next < jobs.length) {
        for (const object of jobs[next++]) await compile(object);
        done++;
        loading.setStatus(`Compiling scene shaders... ${done} / ${total} batches`);
        loading.setStageProgress(done / total);
      }
    };
    await Promise.all(Array.from({ length: COMPILE_POOL }, worker));
  }
  for (const o of hidden) o.visible = true;
  delete gBuffer.updateBefore;
  camera.layers.mask = cameraMask;
  renderer.lighting = rendererLighting;
  renderer.contextNode = rendererContext;
  renderer.setMRT(null);
  renderer.setRenderTarget(null);
  for (const o of culled) o.frustumCulled = true;
}

// The first frame is a pipeline warm-up behind the loading screen, for what precompileShaders() can't reach (the shadow
// map passes): with frustum culling off, every visible material's pipelines compile now instead of stalling the
// first time the camera turns towards it (one chunk / shadow stand-in per shared pipeline is enough)
function renderWarmUpFrame(scene, renderPipeline) {
  const culled = [];
  const pipelines = new Set();
  scene.traverseVisible((o) => {
    const pipeline = o.userData.sharesPipelineWith || o;
    if (pipelines.has(pipeline)) return;
    pipelines.add(pipeline);
    if (o.frustumCulled) {
      culled.push(o);
      o.frustumCulled = false;
    }
  });
  renderPipeline.render();
  for (const o of culled) o.frustumCulled = true;
}

export { precompileShaders, renderWarmUpFrame };
