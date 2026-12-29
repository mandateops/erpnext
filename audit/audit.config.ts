import { defineConfig, Profile } from "@mandateops/audit";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(dir, "..");

export default defineConfig({
  financialProfile: Profile.ProviderEffectsOnly,
  system: {
    compose: path.join(repoRoot, "docker-compose.audit.yml"),
    projectDirectory: repoRoot,
    service: "erpnext",
    port: 8000,
    quiescenceMs: "unknown",
    retryDelayMs: "unknown",
    leaseMs: "unknown",
    startupTimeoutS: 300,
    providerTerms: {
      account: "acct_erpnext_audit",
      operation: "collection",
      idempotencyScope: "payment_entry",
    },
    providers: [
      {
        name: "stripe",
        format: {
          provider: "stripe.payments",
          terms: {
            account: "acct_erpnext_audit",
            tenant: "audit_co",
            agent: "erpnext",
            delegation: "payment_entry",
            destination: "acct_erpnext_audit",
            asset: "usd",
            network: "stripe",
          },
        },
        urlEnv: "STRIPE_PROVIDER_URL",
        credentialEnv: "STRIPE_SECRET_KEY",
      },
    ],
  },
  drainMs: 1000,
  testBudgetMs: 180000,
  hostCommand: [path.join(dir, "node_modules", ".bin", "mandateops")],
});
