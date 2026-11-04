const BASE = process.env.BASE;
await fetch(`${BASE}/api/ghost`);
await fetch(`${BASE}${process.env.PATHNAME}`);
