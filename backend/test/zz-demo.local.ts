import fs from 'node:fs';
import { it } from 'vitest';
import { syntheticCatalogCsv } from '@cd/eval';
import { startStack } from '/home/user/rfq/backend/test/harness.ts';

it('serves the demo', async () => {
  const s = await startStack({ PORT: '3001', WEB_BASE_URL: 'http://127.0.0.1:5173', CORS_ORIGINS: 'http://127.0.0.1:5173' });
  await s.importCatalog(syntheticCatalogCsv());
  await s.addCustomer({ erpId: 'C-10233', name: 'Hartwell Pump & Valve', domain: 'hartwell.test' });
  await s.addCustomer({ erpId: 'C-10418', name: 'Lakeside Conveyor', domain: 'lakeside.test' });
  await s.app.listen(3001);
  await s.quoteFor({ from: 'Dana Ruiz <dana@lakeside.test>', subject: 'Nuts and washers for line 4', body: 'Morning, can you price these?\n\n200 ea 1/2-13 hex nut 304\n200 ea 1/2 flat washer 304 ss\n100 ea 1/2-13 x 2-1/2 304 hex bolt\n\nThanks,\nDana' });
  await s.quoteFor({ from: 'Unknown <buyer@newshop.test>', subject: 'quote pls', body: 'need asap\n50 ea 5/16-18 x 1 gr 5 hex bolt\n' });
  await s.quoteFor({ from: 'Sam Okafor <sam@hartwell.test>', subject: 'RFQ 8812, Plant 2 shutdown', body: 'Hi, please quote the following for Plant 2 shutdown.\n\n100 ea 3/8-16 x 1-1/2 hex cap screw grade 8\n20 ea 1/4-20 x 1 ss hex bolt\n40 ea M8x1.25x30 SHCS 12.9\n25 ea 1/2-13 x 2 gr 5 zinc hex cap screw\n25 ea 1/2-13 x 2-1/4 grade 8 hex bolt\n50 ea 1/2-13 hex nut 304\n40 ea 5/8" flat washer 316 ss\n12 ea 5/8-11 x 3 HHCS 18-8 stainless\n\nShip to: Plant 2, 400 Industrial Rd, Columbus OH\n\nThanks,\nSam Okafor\nMaintenance planner' });
  fs.writeFileSync(process.env.READY!, 'ok');
  while (!fs.existsSync(process.env.READY! + '.stop')) {
    await new Promise((r) => setTimeout(r, 1000));
    if (fs.existsSync(process.env.READY! + '.po')) {
      const { from, subject, body } = JSON.parse(fs.readFileSync(process.env.READY! + '.po', 'utf8'));
      fs.rmSync(process.env.READY! + '.po');
      void s.quoteFor({ from, subject, body }).catch((e: Error) => console.log('PO', e.message));
    }
  }
  await s.close();
}, 7_200_000);
