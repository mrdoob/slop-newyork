import { carArrays } from './car-models.js';

// Models kinds of cars, away from the main thread (see modelCars in cars.js)
self.onmessage = ({ data: kinds }) => {
  const made = [];
  for (const kind of kinds) {
    for (let level = 0; level < 4; level++) {
      const parts = level < 2 ? ['whole', 'glass'] : ['whole'];
      if (level === 3 || (level === 0 && kind === 'taxi')) parts.push('body');
      if (level === 0 && kind === 'taxi') parts.push('left', 'right');
      for (const part of parts) made.push([[kind, level, part].join(), carArrays(kind, level, part)]);
    }
  }
  self.postMessage(made, made.flatMap(([, arrays]) => Object.values(arrays ?? {}).map((a) => a.buffer)));
};
