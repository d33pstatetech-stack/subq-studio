import { archiveUrl } from '../../src/lib/http.js';

// Test-only Worker: exercise both upload paths against a real workerd R2 binding.
export default {
  async fetch(request, env) {
    const kind = new URL(request.url).pathname.slice(1);
    const asset = await archiveUrl(env, {
      provider: 'muapi', model: 'fixture', jobId: kind, url: `https://archive-fixture.example/${kind}.mp4`,
    });
    return Response.json(asset);
  },
};
