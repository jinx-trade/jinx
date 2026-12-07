/**
 * Settings are read as JINX_*. Deployments made before the rename still set the old WEFT_* names, so
 * each WEFT_<NAME> is copied to JINX_<NAME> when JINX_<NAME> is not set. server.ts imports this
 * module first, before anything reads process.env.
 */
const OLD_PREFIX = "WEFT_";

export function applyLegacyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(OLD_PREFIX) || value === undefined) continue;
    const name = `JINX_${key.slice(OLD_PREFIX.length)}`;
    if (env[name] === undefined) env[name] = value;
  }
  return env;
}

applyLegacyEnv();
