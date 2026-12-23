import aws from './aws.js';
import azure, { demoFetch as azureFetch } from './azure.js';
import gcp, { demoFetch } from './gcp.js';

const DEMOS = { az: azure, aws, gcloud: gcp };

/** Drop-in for the real runner and fetchJson, with a short pause so loading states show. */
export const demoIo = {
  async run(tool, args) {
    await new Promise((r) => setTimeout(r, 100));
    return DEMOS[tool.command](args);
  },
  fetchJson: (url, options) => (new URL(url).host.endsWith('.metrics.monitor.azure.com') ? azureFetch : demoFetch)(url, options),
};
