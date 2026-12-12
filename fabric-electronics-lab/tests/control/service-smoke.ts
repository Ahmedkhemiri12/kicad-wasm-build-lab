import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startLabService } from '../../src/service.js';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const databaseUrl = process.env.DATABASE_URL!;
assert.equal(new URL(databaseUrl).hostname, '127.0.0.1');
const lab = await startLabService({
  databaseUrl, databaseSchema: 'e2_service_composition', host: '127.0.0.1', port: 0,
  origin: 'http://127.0.0.1:0', jwtSecret: process.env.E2_JWT_SECRET!,
  upstreamDir: process.env.SOURCE_DIR!, scratchDir: join(process.env.E2_PROFILE_DIR!, 'codec'),
  storage: { driver: 'file', directory: join(process.env.E2_PROFILE_DIR!, 'service-objects') },
});
try {
  assert.equal(lab.gateway.endpoint, '/api/v1/classroom/ws');
  const endpoint = lab.origin + '/api/v1/electronics_projects';
  const noToken = await fetch(endpoint);
  assert.equal(noToken.status, 401);
  const token = await lab.control.auth.issue({ userId: 'service-fixture', tenantId: 'lab-smoke' });
  const created = await fetch(endpoint, { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'CI service composition', visibility: 'classroom' }) });
  assert.equal(created.status, 201);
  const { project } = await created.json() as { project: { id: string; kicadVersion: string } };
  assert.equal(project.kicadVersion, '10.0.7');
  const loaded = await fetch(endpoint + '/' + project.id, { headers: { authorization: 'Bearer ' + token } });
  assert.equal(loaded.status, 200);
  const { role } = await loaded.json() as { role: string };
  assert.equal(role, 'owner');
  await writeFile(join(process.env.E2E4_EVIDENCE!, 'integrated-service.json'), JSON.stringify({
    status: 'PASS', listen: lab.origin, classroomEndpoint: lab.gateway.endpoint, unauthorized: noToken.status,
    created: created.status, role, kicadVersion: project.kicadVersion,
  }, null, 2));
} finally {
  await lab.close();
}
