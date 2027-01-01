import { sculptPeople } from './people-models.js';
import { layOut, paintTile, shareOut } from './people-picture.js';

// A worker that paints its share, one of `count`, of the pedestrians' picture (people.js), so that the game goes on loading
onmessage = ({ data: { index, count } }) => {
  const { tiles } = sculptPeople();
  layOut(tiles);
  for (const t of shareOut(tiles, count)[index]) {
    const data = paintTile(t);
    postMessage({ name: t.name, data }, [data.buffer]);
  }
  close();
};
