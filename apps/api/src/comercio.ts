import { startCommerce } from "./commerce-service.js";

startCommerce().catch((error: unknown) => {
  const code = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "START_FAILED";
  console.error(code);
  process.exitCode = 1;
});
