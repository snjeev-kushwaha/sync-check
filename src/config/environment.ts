import "dotenv/config";

export interface DemoEnvironment {
  webhookSecret: string;
  portalToken: string;
}

export function loadDemoEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): DemoEnvironment {
  return {
    webhookSecret: requiredLocalSecret(env, "WEBHOOK_SECRET"),
    portalToken: requiredLocalSecret(env, "DEMO_PORTAL_TOKEN"),
  };
}

function requiredLocalSecret(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value || value.startsWith("replace-with-")) {
    throw new Error(`${name} must be set in .env before running the demo`);
  }
  return value;
}
