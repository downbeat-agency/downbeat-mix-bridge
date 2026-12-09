// Read-only: prints how this Mac's Dante Virtual Soundcard is subscribed, as the bridge reads it.
//   node scripts/dante-probe.js
// Sends only Dante reads (receive list, transmit names). Changes nothing.
import { DanteRouting } from '../src/danteRouting.js';

const routing = new DanteRouting({ log: (l) => console.log(l), bonjourMs: Number(process.env.BONJOUR_MS ?? 2000), debug: true });
const r = await routing.refresh();
if (!r) {
  console.log('could not read the routing:', routing.status().message);
  process.exit(1);
}
console.log(`this Mac: ${r.self}; console card: ${r.console}`);
for (const [tx, rx] of [...r.txToRx].sort((a, b) => a[0] - b[0])) console.log(`  ${r.console} transmit ${tx} -> Mac receive ${rx}${tx === rx ? '' : '   (moved)'}`);
process.exit(0);
