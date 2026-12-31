// Where the lettering of all vehicles is in their one picture, as [u0, v0, u1, v1] from its lower left corner. That corner
// itself is white: whatever has no lettering points there.

const SIZE = [512, 1024];
const at = (x, y, w, h) => [x / SIZE[0], 1 - (y + h) / SIZE[1], (x + w) / SIZE[0], 1 - y / SIZE[1]];

const DECALS = {
  // (four advertisements & eight bus routes one below the other, and four plates side by side: see the shift in cars.js)
  ad: at(8, 256, 504, 64), route: at(8, 512, 504, 64), number: at(256, 66, 128, 48), taxi: at(0, 66, 256, 108),
  nypd: at(0, 176, 256, 78), courtesy: at(256, 176, 256, 78),
  plateTaxi: at(0, 0, 127, 64),
  plate0: at(128, 0, 128, 64), plate1: at(256, 0, 128, 64), plate2: at(384, 0, 128, 64)
};

export { DECALS, SIZE };

function paintDecals(c) {
  c.fillStyle = '#ffffff';
  c.fillRect(0, 0, ...SIZE);
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  const text = (str, x, y, font, fill, width) => { c.font = font; c.fillStyle = fill; c.fillText(str, x, y, width); };
  // New York plates: gold with a navy band, the newer white ones, a cab's with its medallion number
  [['#f0b416', '#14233c', '7Y48', 'NYC TAXI'], ['#f2b718', '#14233c', 'HXL 2506'], ['#e8edf2', '#162b4c', 'JTR 8319'], ['#f2b718', '#14233c', 'T748219C']].forEach(([bg, ink, label, foot], i) => {
    const x = i * 128;
    c.fillStyle = bg; c.fillRect(x, 0, 128, 64);
    c.fillStyle = ink; c.fillRect(x, 0, 128, 13); c.fillRect(x, 56, 128, 8);
    text('NEW YORK', x + 64, 7, 'bold 9px sans-serif', bg);
    text(label, x + 64, 35, `bold ${foot ? 32 : 25}px sans-serif`, ink, 116);
    if (foot) text(foot, x + 64, 60.5, 'bold 7px sans-serif', bg);
  });
  // A cab's door (the white takes the car's paint) & roof lamp
  const ink = '#111317';
  c.fillStyle = ink;
  c.beginPath(); c.arc(50, 122, 34, 0, Math.PI * 2); c.fill();
  text('T', 50, 124, '900 48px sans-serif', '#ffffff');
  c.textAlign = 'left';
  text('NYC TAXI', 94, 104, '900 34px sans-serif', ink, 158);
  text('7Y48', 94, 136, '700 24px sans-serif', ink);
  text('$3.00 INITIAL FARE', 94, 158, '600 13px sans-serif', ink);
  c.textAlign = 'center';
  c.fillStyle = '#fff3c4'; c.fillRect(256, 66, 128, 48);
  text('7Y48', 320, 90, 'bold 42px sans-serif', ink, 118);
  // The police's doors: blue bands
  for (const x of [0, 256]) {
    c.fillStyle = '#1c3f94'; c.fillRect(x, 182, 256, 46);
    c.fillStyle = '#5aa0dc'; c.fillRect(x, 232, 256, 6);
  }
  text('NYPD', 128, 207, 'italic 900 46px sans-serif', '#ffffff');
  text('COURTESY', 384, 192, 'bold 14px sans-serif', '#ffffff');
  text('PROFESSIONALISM', 384, 206, 'bold 14px sans-serif', '#ffffff');
  text('RESPECT', 384, 220, 'bold 14px sans-serif', '#ffffff');
  // Roof advertisements
  [['#c8102e', '#ffffff', 'italic bold 44px serif', 'Gotham Cola'], ['#0d0d0f', '#d9b866', '600 38px serif', 'CHRONO GENÈVE'],
    ['#2a0f45', '#f2c75c', 'bold 40px serif', 'THE GILDED HOUR'], ['#1f8fd6', '#ffffff', '900 38px sans-serif', 'SKYLINE TOURS']].forEach(([bg, fg, font, name], i) => {
    const y = 256 + i * 64;
    c.fillStyle = bg; c.fillRect(8, y, 504, 64);
    c.fillStyle = fg; c.fillRect(10, y + 55, 492, 2);
    text(name, 256, y + 31, font, fg, 480);
  });
  // Bus routes, in amber lamps
  [['M101', '3 AV / HARLEM'], ['M15', 'SELECT BUS / SOUTH FERRY'], ['M42', '42 ST PIER / UN'], ['M1', '5 AV / HARLEM'], ['M7', 'COLUMBUS AV / 14 ST'],
    ['M60', 'SBS / LAGUARDIA'], ['M4', 'MADISON AV / CLOISTERS'], ['M104', 'BROADWAY / TIMES SQ']].forEach(([route, to], i) => {
    const y = 512 + i * 64;
    c.fillStyle = '#0b0c0e'; c.fillRect(8, y, 504, 64);
    text(route, 78, y + 34, '900 46px sans-serif', '#ff9d1c', 126);
    text(to, 326, y + 34, '700 34px sans-serif', '#ff9d1c', 350);
  });
}

export { paintDecals };
