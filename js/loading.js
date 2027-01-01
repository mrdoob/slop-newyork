// The loading screen: a message, one progress bar for the whole start-up, and how long each stage took.

// Each stage fills a share of it sized after its typical duration (the
// "[init]" timings logged below, on an M1 MacBook Air, those of data, cityGrid, cityLight & compile estimated since; `data` is fetching the code and data before this runs, which
// the stylesheet animates). The fill glides through a stage as a compositor transition, so it keeps moving while the
// stage's synchronous work blocks the main thread, at the pace the earlier stages ran at on this machine.
const STAGE_MS = {
  data: 1100, renderer: 50, lighting: 60, cityGrid: 850, boroughs: 560, landmarks: 200, blocks: 2100,
  streetDetails: 2200, traffic: 860, roadPaint: 170, controllers: 50, culling: 730, ui: 50, postFX: 60,
  compile: 3200, warmup: 1950, gpu: 300
};
const stageNames = Object.keys(STAGE_MS);
const totalStageMs = stageNames.reduce((sum, name) => sum + STAGE_MS[name], 0);

function createLoadingScreen() {
  const overlay = document.getElementById('loading-overlay');
  const status = document.getElementById('loading-status');
  const fill = document.getElementById('loading-progress');
  const startedAt = performance.now();
  let stage = { from: 0, to: STAGE_MS.data / totalStageMs };

  const setProgress = (p, seconds = 0.3) => {
    if (!fill) return;
    fill.style.animation = 'none';
    fill.style.transition = `transform ${seconds}s ${seconds > 0.3 ? 'linear' : 'ease'}`;
    fill.style.transform = `scaleX(${Math.min(1, Math.max(0, p))})`;
  };
  // Progress through the current stage, for stages that can measure it
  const setStageProgress = (f) => setProgress(stage.from + (stage.to - stage.from) * f);

  function begin(message, name, glide = true) {
    if (status) status.textContent = message;
    const index = stageNames.indexOf(name);
    const before = stageNames.slice(0, index).reduce((sum, n) => sum + STAGE_MS[n], 0);
    stage = { from: before / totalStageMs, to: (before + STAGE_MS[name]) / totalStageMs };
    if (!glide) return setProgress(stage.from);
    const ranMs = before - STAGE_MS.data;
    const pace = ranMs >= 1000 ? Math.min(4, Math.max(0.5, (performance.now() - startedAt) / ranMs)) : 1;
    setProgress(stage.to, (STAGE_MS[name] * pace) / 1000);
  }

  async function show(message, name, glide) {
    begin(message, name, glide);
    if (document.hidden) return;
    // Let the label paint before synchronous work. The timeout also lets hidden tabs keep loading.
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 100);
      requestAnimationFrame(() => {
        clearTimeout(timeout);
        setTimeout(resolve, 0);
      });
    });
  }

  // Start-up phase timings (logged once as "[init] ...") to keep load-time regressions traceable
  const timings = [];
  let lastMark = performance.now();
  const mark = (label) => {
    const now = performance.now();
    timings.push(`${label} ${Math.round(now - lastMark)}ms`);
    lastMark = now;
  };

  const setStatus = (message) => { if (status) status.textContent = message; };

  // Leaves the message up, for good
  function fail(message) {
    if (fill) fill.parentElement.style.visibility = 'hidden';
    setStatus(message);
  }

  function finish() {
    console.log(`[init] ${timings.join(', ')}`);
    setProgress(1);
    if (overlay) overlay.classList.add('hidden');
  }

  return { show, begin, setStageProgress, setStatus, mark, fail, finish };
}

export { createLoadingScreen };
