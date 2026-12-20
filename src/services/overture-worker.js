/**
 * Worker thread: reads the Sri Lankan businesses out of one Overture Maps release (public Parquet files on S3).
 * Only the parts of the files that cover Sri Lanka are downloaded (the files are sorted by location and each part
 * lists its map area). Runs off the main thread, so decoding never slows the chat down.
 * Posts { rows: [...] } in chunks, then { done: true } (or { error }).
 */
import { parentPort, workerData } from 'node:worker_threads';
import { asyncBufferFromUrl, parquetMetadataAsync, parquetReadObjects } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { placeRow } from './overture-map.js';

const { base, release } = workerData;
const LK = { xmin: 79.4, xmax: 82.0, ymin: 5.8, ymax: 10.0 };
const COLUMNS = ['id', 'names', 'taxonomy', 'websites', 'emails', 'socials', 'phones', 'addresses', 'bbox', 'operating_status', 'confidence'];

async function run() {
  const list = await (await fetch(`${base}?list-type=2&prefix=release/${release}/theme=places/type=place/`)).text();
  const keys = [...list.matchAll(/<Key>([^<]+\.parquet)<\/Key>/g)].map((m) => m[1]);
  if (!keys.length) throw new Error(`No Overture files for release ${release}`);
  let found = 0;
  for (const key of keys) {
    const file = await asyncBufferFromUrl({ url: base + key });
    const md = await parquetMetadataAsync(file);
    const col = (p) => md.row_groups[0].columns.findIndex((c) => c.meta_data.path_in_schema.join('.') === p);
    const [x0, x1, y0, y1] = ['bbox.xmin', 'bbox.xmax', 'bbox.ymin', 'bbox.ymax'].map(col);
    let start = 0;
    for (const rg of md.row_groups) {
      const n = Number(rg.num_rows); const st = (j) => rg.columns[j].meta_data.statistics;
      if (st(x1).max_value >= LK.xmin && st(x0).min_value <= LK.xmax && st(y1).max_value >= LK.ymin && st(y0).min_value <= LK.ymax) {
        const rows = await parquetReadObjects({ file, metadata: md, compressors, rowStart: start, rowEnd: start + n, columns: COLUMNS });
        const out = [];
        for (const r of rows) {
          if (r.bbox.xmin < LK.xmin || r.bbox.xmin > LK.xmax || r.bbox.ymin < LK.ymin || r.bbox.ymin > LK.ymax) continue;
          const row = placeRow(r, release); if (row) out.push(row);
        }
        found += out.length;
        if (out.length) parentPort.postMessage({ rows: out });
      }
      start += n;
    }
  }
  parentPort.postMessage({ done: true, found });
}
run().catch((e) => parentPort.postMessage({ error: e.message }));
