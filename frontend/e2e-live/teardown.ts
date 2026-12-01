import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { FullConfig } from '@playwright/test';

const backend = fileURLToPath(new URL('../../backend/', import.meta.url));
const eraseGraph = `
from app.config import get_settings
from neo4j import GraphDatabase

settings = get_settings()
with GraphDatabase.driver(
    settings.neo4j_uri, auth=(settings.neo4j_user, settings.neo4j_password)
) as driver, driver.session() as session:
    query = """CYPHER 5 MATCH (n)
        WHERE n.group_id STARTS WITH $prefix
        RETURN DISTINCT n.group_id AS group_id"""
    prefix = settings.group_id("scope").removesuffix("scope")
    for row in session.run(query, prefix=prefix).data():
        session.run(
            "CYPHER 5 MATCH (n {group_id: $group_id}) DETACH DELETE n",
            group_id=row["group_id"],
        ).consume()
    if session.run(query, prefix=prefix).peek() is not None:
        raise RuntimeError("Agent live test graph was not fully removed")
`;

export default async function teardown({ metadata }: FullConfig) {
  const { agentNamespace: namespace, neo4jUri } = metadata;
  if (typeof namespace !== 'string' ||
    !/^agent-live-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(namespace)) {
    throw new Error('Expected a per-run agent live namespace');
  }
  try {
    await promisify(execFile)(path.join(backend, 'venv/bin/python'), ['-c', eraseGraph], {
      cwd: backend,
      env: { ...process.env, CASE_NAMESPACE: namespace, NEO4J_URI: neo4jUri },
    });
  } finally {
    await Promise.all([
      rm(path.join(backend, 'data', namespace), { recursive: true, force: true }),
      rm(path.join(tmpdir(), `${namespace}.json`), { force: true }),
    ]);
  }
}
