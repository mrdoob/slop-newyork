// What the workers of workers.js can do. Each task gives { result, transfer }; the modules load when a worker first needs them.

let _people = null;
/** Everybody, sculpted. (Once: the models pile up in people-models.js) */
const people = () => _people ??= Promise.all([import('./people-models.js'), import('./people-picture.js')]).then(([{ sculptPeople }, picture]) => {
  const sculpted = sculptPeople();
  picture.layOut(sculpted.tiles);
  return { sculpted, picture };
});

const tile = async (name) => {
  const made = (await import('./ground-tiles.js'))[name]();
  return { result: made, transfer: made.map((level) => level.data.buffer) };
};

const TASKS = {
  /** A data file's bytes, as JSON: text is the fastest way out of a worker, copying many small arrays takes longer */
  async unpack(bytes) {
    return { result: JSON.stringify((await import('./unpack.js')).unpack(bytes)) };
  },

  /** The ground's textures (ground-textures.js) */
  asphalt: () => tile('asphaltTile'),
  concrete: () => tile('concreteTile'),
  cracks: () => tile('crackTile'),
  waves: () => tile('waveTile'),

  /** What each of the advertising screens' channels casts on Times Square (city-light.js) */
  async screenLight(input) {
    const data = (await import('./screen-light.js')).castLight(input);
    return { result: data, transfer: [data.buffer] };
  },

  /** Kinds of cars, 'suv,police', at every level of detail (cars.js) */
  async cars(kinds) {
    const { carArrays } = await import('./car-models.js');
    const made = [];
    for (const kind of kinds.split(',')) {
      for (let level = 0; level < 4; level++) {
        const parts = ['whole', 'glass'];
        if (level === 3 || (level < 2 && kind === 'taxi')) parts.push('body');
        if (level === 0 && kind === 'taxi') parts.push('left', 'right');
        for (const part of parts) made.push([[kind, level, part].join(), carArrays(kind, level, part)]);
      }
    }
    return { result: made, transfer: made.flatMap(([, arrays]) => Object.values(arrays ?? {}).map((a) => a.buffer)) };
  },

  /** The pedestrians' models, packed (people.js) */
  async sculpt() {
    const { sculpted, picture } = await people();
    const packed = picture.packPeople(sculpted);
    return { result: { ...packed, index: packed.index.map((level) => Uint32Array.from(level)), tiles: packed.tiles.map(({ name, w, h, x, y }) => ({ name, w, h, x, y })) } };
  },

  /** One of `count` equal shares of the picture they wear: 'index,count' */
  async paint(share) {
    const [index, count] = share.split(',').map(Number);
    const { sculpted, picture } = await people();
    const parts = picture.shareOut(sculpted.tiles, count)[index].map((t) => ({ name: t.name, data: picture.paintTile(t) }));
    return { result: parts, transfer: parts.map(({ data }) => data.buffer) };
  }
};

if (typeof WorkerGlobalScope !== 'undefined') {
  globalThis.onmessage = async ({ data: { task, input } }) => {
    try {
      const { result, transfer = [] } = await TASKS[task](input);
      postMessage({ result }, transfer);
    } catch (error) {
      postMessage({ error: error.message || String(error) });
    }
  };
}

export { TASKS };
