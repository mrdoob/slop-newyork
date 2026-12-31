import { sculptPeople } from './people-models.js';
import { layOut, paintTile } from './people-picture.js';

// A worker that paints every `count`th part of the pedestrians' picture (people.js), so that the game goes on loading
onmessage = ({ data: { index, count } }) => {
  const { tiles } = sculptPeople();
  layOut(tiles);
  tiles.sort((a, b) => b.w * b.h - a.w * a.h).forEach((t, i) => {
    if (i % count !== index) return;
    const data = paintTile(t);
    postMessage({ name: t.name, data }, [data.buffer]);
  });
  close();
};
